// @vitest-environment node
import * as gate from '@/services/sync/cloudSyncProvider';
import * as native from '@/services/sync/providers/sftp/SFTPProvider';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { afterEach, expect, test, vi } from 'vitest';
import { FileSyncEngine } from '@/services/sync/file/engine';
import type { LocalStore } from '@/services/sync/file/localStore';
import { withTransferLog } from '@/services/sync/file/transferLog';
import { FileSyncError } from '@/services/sync/file/provider';
import { createFileSyncProvider } from '@/services/sync/file/providerRegistry';
import {
  createSFTPProvider,
  openNativeSFTP,
  type VerifiedSession,
} from '@/services/sync/providers/sftp/SFTPProvider';
import type { Book, BookConfig, BookNote } from '@/types/book';
vi.mock('@/services/environment', () => ({ isTauriAppPlatform: () => false }));
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanup.length) await cleanup.pop()!();
});

// CI uses an in-memory revision store. An explicit interpreter runs the same
// cases through two generated loopback SSH sessions, without any user config.
const python = process.env['READ_ON_SFTP_TEST_PYTHON'];
function channel() {
  if (python) {
    const child = spawn(python, ['-B', '../../scripts/sftp-prototype/engine_fixture.py'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { NODE_ENV: 'test', PYTHONNOUSERSITE: '1' },
    });
    const done = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    cleanup.push(async () => {
      child.stdin.end();
      expect((await done)[0]).toBe(0);
    });
    return async (...args: unknown[]) => {
      child.stdin.write(JSON.stringify(args) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('Fixture exited');
      return JSON.parse(line.value);
    };
  }
  const files = new Map<string, { revision: string; body: string }>();
  return async (_device: unknown, op: unknown, key: unknown, ...args: unknown[]) => {
    const path = String(key),
      prev = files.get(path);
    if (op === 'read') return prev ?? null;
    if (op !== 'commit') throw new Error('Unexpected fixture operation');
    if ((prev?.revision ?? null) !== args[1]) return 'conflict';
    const body = String(args[0]);
    files.set(path, {
      body,
      revision: createHash('sha256')
        .update(JSON.stringify([path, args]))
        .digest('hex'),
    });
    return 'ok';
  };
}
const book = (hash: string): Book => ({
  hash,
  title: hash,
  sourceTitle: hash,
  author: '',
  format: 'EPUB',
  createdAt: 1,
  updatedAt: 2,
});
const config = (id: string): BookConfig => ({
  updatedAt: 2,
  booknotes: [{ id, updatedAt: 2, note: id } as BookNote],
});
const unused = async (): Promise<never> => {
  throw new Error('Unexpected fixture operation');
};
const fixture = (methods: Partial<VerifiedSession>): VerifiedSession => ({
  mkdir: unused,
  list: unused,
  readRevision: unused,
  commit: unused,
  readBytes: unused,
  putBytes: unused,
  stat: unused,
  upload: unused,
  download: unused,
  publishImmutable: unused,
  ...methods,
});
function pair() {
  const rpc = channel();
  // Hold each device at its first shared snapshot until both reads complete.
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let waiting = 0;
  const engine = (i: number) =>
    new FileSyncEngine(
      withTransferLog(
        createSFTPProvider(
          fixture({
            mkdir: async () => {},
            readRevision: async (path: string) => {
              const snapshot = await rpc(i, 'read', path);
              if (path.endsWith('/library.json') || (snapshot && path.endsWith('/config.json'))) {
                if (++waiting === 2) release();
                await barrier;
              }
              return snapshot;
            },
            commit: async (path: string, body: string, parent: string | null) => {
              if ((await rpc(i, 'commit', path, body, parent)) !== 'ok')
                throw new FileSyncError('stale', 'CONFLICT');
            },
          }),
        ),
        'sftp',
      ),
      {
        preserveNoteRevisions: async () => {},
        loadConfig: async (row: Book) => config(row.hash),
        loadBookCover: async () => null,
      } as unknown as LocalStore,
    );
  return [engine(0), engine(1)] as const;
}
test('SFTP settings cannot authorize an unverified session', async () => {
  expect(await openNativeSFTP()).toBeNull();
  expect(await createFileSyncProvider('sftp', { sftp: { enabled: true } })).toBeNull();
});
test('registry refuses dual transports and never caches an expired SFTP session', async () => {
  const allow = vi.spyOn(gate, 'isSupportedFileSyncBackend').mockReturnValue(true);
  const open = vi
    .spyOn(native, 'openNativeSFTP')
    .mockResolvedValueOnce(fixture({}))
    .mockResolvedValue(null);
  const sftp = { enabled: true };
  try {
    expect(
      await createFileSyncProvider('sftp', {
        sftp,
        webdav: { enabled: true } as import('@/types/settings').WebDAVSettings,
      }),
    ).toBeNull();
    expect(open).not.toHaveBeenCalled();
    expect(await createFileSyncProvider('sftp', { sftp })).not.toBeNull();
    expect(await createFileSyncProvider('sftp', { sftp })).toBeNull();
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    open.mockRestore();
    allow.mockRestore();
  }
});
test('two SFTP writers rebase the losing index update', async () => {
  const clients = pair();
  const run = (i: number) =>
    clients[i]!.syncLibrary([book(String(i))], {
      strategy: 'send',
      deviceId: String(i),
      syncBooks: false,
    });
  const results = await Promise.all([run(0), run(1)]);
  expect(results.map((r) => r.indexPushFailed).sort()).toEqual([false, true]);
  expect((await run(results.findIndex((r) => r.indexPushFailed))).indexPushFailed).toBe(false);
  expect((await clients[0].pullLibraryIndex())?.books.map((b) => b.hash).sort()).toEqual([
    '0',
    '1',
  ]);
});
test('independent note edits survive the stale writer retry without HTTP validators', async () => {
  const clients = pair(),
    row = book('same');
  await clients[0].pushBookConfig(row, config('original'), 'seed');
  const run = (i: number) => clients[i]!.pushBookConfig(row, config(String(i)), String(i));
  const results = await Promise.allSettled([run(0), run(1)]);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { code: 'CONFLICT' } },
  ]);
  await run(results.findIndex((r) => r.status === 'rejected'));
  expect((await clients[0].readBookConfig(row))?.booknotes.map((n) => n.id).sort()).toEqual([
    '0',
    '1',
    'original',
  ]);
});
test('interrupted upload cannot publish, truncation cannot replace a complete file, retry publishes once', async () => {
  const upload = vi
    .fn()
    .mockRejectedValueOnce(new Error('sensitive backend detail'))
    .mockResolvedValue(undefined);
  const publishImmutable = vi.fn();
  const stat = vi.fn().mockResolvedValueOnce({ size: 3 }).mockResolvedValue({ size: 4 });
  const provider = createSFTPProvider(
    fixture({
      upload,
      stat,
      publishImmutable,
    }),
  );
  const run = () =>
    provider.publishBookFile!('/Readest/books/sample/book.pdf', 4, async (path) => {
      await provider.uploadStream!(path, 'fixture');
    });
  await expect(run()).rejects.toMatchObject({ message: 'SFTP transfer failed', code: 'NETWORK' });
  await expect(run()).rejects.toMatchObject({ code: 'CONFLICT' });
  expect(publishImmutable).not.toHaveBeenCalled();
  await run();
  expect(publishImmutable).toHaveBeenCalledTimes(1);
  expect(new Set(upload.mock.calls.map((c) => c[0])).size).toBe(3);
});
test('missing revisions and unconditional metadata writes stop before publication', async () => {
  const commit = vi.fn();
  const provider = createSFTPProvider(
    fixture({
      commit,
      readRevision: async () => ({ body: '{}', revision: '' }),
    }),
  );
  const path = '/Readest/library.json';
  await expect(provider.readVersionedText!(path)).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(provider.writeText(path, '{}')).rejects.toMatchObject({ code: 'CONFLICT' });
  await expect(provider.writeConditionalText!(path, '{}', 'invalid')).rejects.toMatchObject({
    code: 'CONFLICT',
  });
  expect(commit).not.toHaveBeenCalled();
});
if (python)
  test('engine retries interrupted streams through the relay without publishing a partial file', async () => {
    const rpc = channel();
    const size = 129 * (65536 - 3);
    let cutUpload = true,
      cutDownload = true;
    let finalPath = '';
    const provider = createSFTPProvider(
      fixture({
        mkdir: async () => {},
        upload: async (path) => {
          if (cutUpload) {
            cutUpload = false;
            if ((await rpc(0, 'cut-upload', path)) === 'interrupted')
              throw new Error('connection lost');
          }
          expect(await rpc(0, 'upload', path)).toBe('ok');
        },
        stat: async (path) => {
          const bytes = await rpc(0, 'stat', path);
          return bytes === null ? null : { size: bytes };
        },
        publishImmutable: async (staged, path, length) => {
          expect(await rpc(0, 'publish', staged, length)).toBe('ok');
          finalPath = path;
        },
        list: async (dir) => {
          const files = ['abandoned.part', 'revision.next'];
          if (finalPath) files.push(finalPath.split('/').at(-1)!);
          return files.map((name) => ({ name, path: dir + '/' + name, isDirectory: false }));
        },
        download: async (path) => {
          expect(path).toBe(finalPath);
          if (cutDownload) {
            cutDownload = false;
            if ((await rpc(1, 'cut-download', path)) === 'interrupted')
              throw new Error('connection lost');
          }
          expect(await rpc(1, 'download', path)).toBe('ok');
        },
        readBytes: async () => null,
        readRevision: async () => null,
      }),
    );
    const engine = new FileSyncEngine(withTransferLog(provider, 'sftp'), {
      resolveLocalBookPath: async () => ({ path: 'generated', size }),
      prepareLocalBookPath: async () => 'output',
      loadConfig: async () => null,
    } as unknown as LocalStore);
    const row = book('sample');
    await expect(engine.pushBookFile(row)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(finalPath).toBe('');
    expect(await engine.downloadBookFile(row)).toBe(false);
    expect(await engine.pushBookFile(row)).toEqual({ uploaded: true });
    expect(await provider.head(finalPath)).toEqual({ size });
    await expect(engine.downloadBookFile(row)).rejects.toMatchObject({ code: 'NETWORK' });
    expect(await engine.downloadBookFile(row)).toBe(true);
  });

const nativeProbe = process.env['READ_ON_SSH_PROBE'];
if (python && nativeProbe)
  test('two native sessions publish complete index successors after a disconnect and stale commit', async () => {
    const child = spawn(python, ['-B', '../../scripts/sftp-prototype/trial_fixture.py'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { NODE_ENV: 'test', READ_ON_SSH_PROBE: nativeProbe, PYTHONNOUSERSITE: '1' },
    });
    const done = once(child, 'close');
    cleanup.push(async () => {
      child.stdin.end();
      expect((await done)[0]).toBe(0);
    });
    const lines = createInterface({ input: child.stdout });
    let id = 0;
    const rpc = (device: number, operation: string, ...args: unknown[]) =>
      new Promise<unknown>((resolve, reject) => {
        const seq = ++id;
        function closed() {
          lines.off('line', receive);
          reject(new Error('native client stopped'));
        }
        function receive(line: string) {
          const [key, result] = JSON.parse(line);
          if (key !== seq) return;
          lines.off('line', receive);
          lines.off('close', closed);
          resolve(result);
        }
        lines.on('line', receive);
        lines.once('close', closed);
        child.stdin.write(JSON.stringify([seq, device, operation, ...args]) + '\n');
      });
    const engine = (device: number) =>
      new FileSyncEngine(
        withTransferLog(
          createSFTPProvider(
            fixture({
              mkdir: async () => {},
              readRevision: async (path) => {
                expect(path).toBe('/Readest/library.json');
                return (await rpc(device, 'read')) as { revision: string; body: string };
              },
              commit: async (path, body, parent) => {
                expect(path).toBe('/Readest/library.json');
                const result = await rpc(device, 'commit', parent, body);
                if (result !== 'ok')
                  throw new FileSyncError(
                    'unpublished',
                    result === 'conflict' ? 'CONFLICT' : 'NETWORK',
                  );
              },
            }),
          ),
          'sftp',
        ),
        { loadConfig: async () => null, loadBookCover: async () => null } as unknown as LocalStore,
      );
    const peers = [engine(0), engine(1)];
    const sync = (i: number) =>
      peers[i]!.syncLibrary([book('peer' + i)], {
        strategy: 'send',
        syncBooks: false,
        deviceId: 'device' + i,
      });
    expect((await sync(0)).indexPushFailed).toBe(true);
    expect((await peers[1]!.pullLibraryIndex())?.books).toEqual([]);
    const results = await Promise.all([sync(0), sync(1)]);
    expect(results.map((r) => r.indexPushFailed).sort()).toEqual([false, true]);
    expect((await sync(results.findIndex((r) => r.indexPushFailed))).indexPushFailed).toBe(false);
    for (const peer of peers)
      expect((await peer.pullLibraryIndex())?.books.map((b) => b.hash).sort()).toEqual([
        'peer0',
        'peer1',
      ]);
  }, 100000);
