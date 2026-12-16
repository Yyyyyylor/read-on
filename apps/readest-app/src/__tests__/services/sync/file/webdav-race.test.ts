// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest';
import { FileSyncEngine } from '@/services/sync/file/engine';
import type { LocalStore } from '@/services/sync/file/localStore';
import { withTransferLog } from '@/services/sync/file/transferLog';
import { createWebDAVProvider } from '@/services/sync/providers/webdav/WebDAVProvider';
import type { Book, BookConfig, BookNote } from '@/types/book';
import type { WebDAVSettings } from '@/types/settings';

vi.mock('@/services/environment', () => ({ isTauriAppPlatform: () => false }));
afterEach(() => vi.unstubAllGlobals());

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

function pair(recovery?: LocalStore['preserveNoteRevisions']) {
  // Interleave two real provider instances at the HTTP boundary. Both GETs
  // see the same snapshot before either writer reaches the conditional PUT.
  const files = new Map<string, { text: string; etag: string }>();
  let revision = 0;
  const fetch = async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const current = files.get(path);
    if (init.method === 'MKCOL') return new Response(null, { status: 201 });
    if (init.method === 'GET')
      return current
        ? new Response(current.text, { headers: { ETag: current.etag } })
        : new Response(null, { status: 404 });
    if (init.method !== 'PUT') throw new Error('Unexpected request: ' + init.method);
    const headers = new Headers(init.headers);
    if (current ? headers.get('If-Match') !== current.etag : headers.get('If-None-Match') !== '*') {
      return new Response(null, { status: 412 });
    }
    files.set(path, { text: String(init.body), etag: '"' + ++revision + '"' });
    return new Response(null, { status: 201 });
  };
  vi.stubGlobal('window', { fetch });
  const device = () =>
    new FileSyncEngine(
      withTransferLog(
        createWebDAVProvider({
          rootPath: '/',
          serverUrl: 'https://dav.example',
          username: 'test',
          password: 'test',
        } as WebDAVSettings),
        'webdav',
      ),
      {
        preserveNoteRevisions: recovery,
        loadConfig: async (row: Book) => config(row.hash),
        loadBookCover: async () => null,
      } as unknown as LocalStore,
    );
  return [device(), device()] as const;
}

test('a losing library writer retries from the new index without dropping either book', async () => {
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

test('an editor racing another device cannot replace a newer note set', async () => {
  const clients = pair();
  const row = book('same');
  await clients[0].pushBookConfig(row, config('original'), 'seed');
  const run = (i: number) => clients[i]!.pushBookConfig(row, config(String(i)), String(i));
  const results = await Promise.allSettled([run(0), run(1)]);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: { code: 'CONFLICT', status: 412 } },
  ]);
  await run(results.findIndex((r) => r.status === 'rejected'));
  expect((await clients[0].readBookConfig(row))?.booknotes.map((n) => n.id).sort()).toEqual([
    '0',
    '1',
    'original',
  ]);
});

test('an unavailable recovery directory blocks a conflicting overwrite', async () => {
  const [a, b] = pair(async () => {
    throw new Error('no space');
  });
  const row = book('h');
  await a.pushBookConfig(row, config('id'), 'a');
  const edit = config('id');
  edit.booknotes![0]!.note = 'edit';
  edit.booknotes![0]!.updatedAt = 5;
  await expect(b.pushBookConfig(row, edit, 'b')).rejects.toThrow('no space');
  expect((await a.readBookConfig(row))?.booknotes[0]?.note).toBe('id');
});
