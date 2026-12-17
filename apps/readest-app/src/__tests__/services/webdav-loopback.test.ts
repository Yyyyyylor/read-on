// @vitest-environment node
import { test, expect, vi } from 'vitest';
import { createWebDAVProvider } from '@/services/sync/providers/webdav/WebDAVProvider';
import type { WebDAVSettings } from '@/types/settings';
import { FileSyncEngine } from '@/services/sync/file/engine';
import type { LocalStore } from '@/services/sync/file/localStore';
import type { Book, BookNote } from '@/types/book';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const port = Number(process.env['READ_ON_TEST_DAV_PORT']);

vi.mock('@/services/environment', () => ({ isTauriAppPlatform: () => false }));
test.skipIf(!port)('isolated DAV', async ({ onTestFinished }) => {
  vi.stubGlobal('window', { fetch });
  const rootPath = '/trial-' + crypto.randomUUID();
  const make = () =>
    createWebDAVProvider({
      serverUrl: 'http://127.0.0.1:' + port,
      rootPath,
      username: 'test',
      password: 'test',
    } as WebDAVSettings);
  const a = make(),
    b = make();
  await a.ensureDir([rootPath]);
  onTestFinished(async () => {
    try {
      await a.deleteDir(rootPath);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  const path = rootPath + '/condition';
  await a.writeConditionalText!(path, 'a', null);
  const v = await b.readVersionedText!(path);
  expect(v?.text).toBe('a');
  expect(v?.etag).toBeTruthy();
  await a.writeConditionalText!(path, 'newer content', v!.etag!);
  await expect(b.writeConditionalText!(path, 'stale', v!.etag!)).rejects.toMatchObject({
    status: 412,
  });
  const pdf = await readFile('src/__tests__/fixtures/data/sample-alice.pdf');
  const hash = 'demo';
  const book = {
    hash,
    format: 'PDF',
    title: 'Alice',
    sourceTitle: 'Alice',
    createdAt: 1,
    updatedAt: 3,
    author: 'test',
  } as Book;
  const cfg = (id: string) => ({
    updatedAt: 4,
    booknotes: [{ id, note: id, updatedAt: 3 } as BookNote],
  });
  const store = {
    loadConfig: async () => cfg('a'),
    loadBookCover: async () => null,
    saveBookConfig: async () => {},
    markBooksUploaded: async () => {},
    loadBookFile: async () => ({ bytes: new Uint8Array(pdf).buffer, size: pdf.byteLength }),
  } as unknown as LocalStore;
  const A = new FileSyncEngine(a, store),
    B = new FileSyncEngine(b, store);
  await A.pushBookConfig(book, cfg('a'), 'A');
  await B.pushBookConfig(book, cfg('b'), 'B');
  expect((await A.readBookConfig(book))!.booknotes).toHaveLength(2);
  expect((await A.pushBookFile(book)).uploaded).toBe(true);
  const dir = rootPath + '/Readest/books/demo';
  const file = (await b.list(dir)).find((e) => e.name.endsWith('.pdf'))!;
  expect(file).toBeDefined();
  expect(pdf.equals(new Uint8Array((await b.readBinary(file.path))!))).toBe(true);
  // Interrupt a 64 MiB upload after the first 1 MiB reaches staging.
  await expect(
    b.publishBookFile!(file.path, 64 * 1024 * 1024, async (temporary) => {
      await b.writeBinary(temporary, new ArrayBuffer(1024 * 1024));
      throw new Error('interrupted');
    }),
  ).rejects.toThrow('interrupted');
  expect((await a.list(dir + '/uploads')).length).toBe(0);
  await expect(
    b.publishBookFile!(file.path, 3, (p) => b.writeBinary(p, new Uint8Array(3).buffer)),
  ).rejects.toMatchObject({ status: 412 });
  expect(pdf.equals(new Uint8Array((await b.readBinary(file.path))!))).toBe(true);

  const options = { deviceId: 'A', strategy: 'silent', syncBooks: false } as const;
  const offloaded = { ...book, downloadedAt: null, uploadedAt: 4 };
  const first = await A.syncLibrary([offloaded], options);
  expect(first.indexPushFailed).toBe(false);
  expect(first.failures).toBe(0);
  expect(await b.head(file.path)).not.toBeNull();

  // A separate copy, outside both clients and the DAV root, survives an
  // explicit deletion. Restore into an isolated root, not over the live index.
  const backup = await mkdtemp(join(tmpdir(), 'read-on-restore-'));
  onTestFinished(() => rm(backup, { recursive: true, force: true }));
  const savedPDF = join(backup, 'Alice.pdf');
  const savedConfig = join(backup, 'config.json');
  await writeFile(savedPDF, new Uint8Array((await b.readBinary(file.path))!));
  await writeFile(savedConfig, (await b.readText(dir + '/config.json'))!);
  const deleted = { ...offloaded, updatedAt: 8, deletedAt: 8, fileSyncDeletionRequestedAt: 8 };
  // Another writer advances the index between this run's GET and PUT.
  // A stale tombstone must not trigger directory removal.
  const original = a.writeConditionalText!;
  a.writeConditionalText = async (path, body, etag) => {
    if (path.endsWith('/library.json')) {
      const newer = JSON.parse((await b.readText(path))!);
      newer.updatedAt += 1;
      await b.writeConditionalText!(path, JSON.stringify(newer, null, 2), etag);
    }
    await original(path, body, etag);
  };
  const stale = await A.syncLibrary([deleted], { ...options, fullSync: true });
  expect(stale.indexPushFailed).toBe(true);
  expect(await b.head(file.path)).not.toBeNull();
  a.writeConditionalText = original;
  const deletion = await A.syncLibrary([deleted], options);
  expect(deletion.indexPushFailed).toBe(false);
  expect(deletion.failures).toBe(0);
  expect((await B.pullLibraryIndex())?.books[0]?.deletedAt).toBe(8);
  expect(await b.head(file.path)).not.toBeNull();
  expect(await b.readText(dir + '/config.json')).toBe(await readFile(savedConfig, 'utf8'));
  const restore = rootPath + '/restore';
  await b.ensureDir([restore]);
  await b.writeBinary(restore + '/Alice.pdf', new Uint8Array(await readFile(savedPDF)).buffer);
  await b.writeConditionalText!(
    restore + '/config.json',
    await readFile(savedConfig, 'utf8'),
    null,
  );
  expect(pdf.equals(new Uint8Array((await a.readBinary(restore + '/Alice.pdf'))!))).toBe(true);
  expect(JSON.parse((await a.readText(restore + '/config.json'))!).booknotes).toHaveLength(2);
});
