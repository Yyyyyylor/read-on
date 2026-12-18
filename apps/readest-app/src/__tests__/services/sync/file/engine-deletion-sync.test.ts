// @vitest-environment node
import { describe, expect, test, vi } from 'vitest';

import type { Book, BookConfig, BookNote } from '@/types/book';
import { FileSyncEngine } from '@/services/sync/file/engine';
import type { FileSyncProvider } from '@/services/sync/file/provider';
import type { LocalStore } from '@/services/sync/file/localStore';
import type { RemoteLibraryIndex } from '@/services/sync/file/wire';

/**
 * #4860: WebDAV deletions must propagate. Three behaviours are exercised here:
 *   1. a peer's tombstone deletes the book locally (edit-wins-over-delete guard),
 *   2. the deleted book's remote hash directory is retained on the server,
 *   3. a tombstone for a book this device never had survives the index re-push
 *      (otherwise the deletion would silently vanish from library.json).
 */

const makeBook = (hash: string, overrides: Partial<Book> = {}): Book => ({
  hash,
  format: 'EPUB',
  title: `Book ${hash}`,
  sourceTitle: `Book ${hash}`,
  author: 'A',
  createdAt: 1,
  updatedAt: 1,
  ...overrides,
});

type Captured = { writes: { path: string; body: string }[]; deletedDirs: string[] };

const fakeProvider = (
  opts: Partial<FileSyncProvider> & { captured?: Captured } = {},
): FileSyncProvider => ({
  rootPath: '/',
  readText: opts.readText ?? (async () => null),
  readBinary: opts.readBinary ?? (async () => null),
  head: opts.head ?? (async () => null),
  list: opts.list ?? (async () => []),
  writeText:
    opts.writeText ??
    (async (path: string, body: string) => {
      opts.captured?.writes.push({ path, body });
    }),
  writeBinary: opts.writeBinary ?? (async () => {}),
  ensureDir: opts.ensureDir ?? (async () => {}),
  deleteDir:
    opts.deleteDir ??
    (async (path: string) => {
      opts.captured?.deletedDirs.push(path);
    }),
  uploadStream: opts.uploadStream,
  downloadStream: opts.downloadStream,
});

const fakeStore = (opts: Partial<LocalStore> = {}): LocalStore => ({
  loadConfig: opts.loadConfig ?? (async () => null),
  saveBookConfig: opts.saveBookConfig ?? (async () => {}),
  loadBookFile: opts.loadBookFile ?? (async () => null),
  resolveLocalBookPath: opts.resolveLocalBookPath ?? (async () => null),
  saveBookFile: opts.saveBookFile ?? (async () => {}),
  prepareLocalBookPath: opts.prepareLocalBookPath ?? (async () => '/local/dst'),
  loadBookCover: opts.loadBookCover ?? (async () => null),
  saveBookCover: opts.saveBookCover ?? (async () => {}),
  addBookToLibrary: opts.addBookToLibrary ?? (async () => {}),
  updateBookMetadata: opts.updateBookMetadata ?? (async () => {}),
  deleteBookLocally: opts.deleteBookLocally ?? (async () => {}),
  markBooksUploaded: opts.markBooksUploaded ?? (async () => {}),
});

const makeIndex = (books: Book[]): RemoteLibraryIndex => ({
  schemaVersion: 1,
  updatedAt: 1,
  books,
});

const libraryWrite = (captured: Captured) =>
  captured.writes.find((w) => w.path.endsWith('library.json'));

describe('FileSyncEngine.syncLibrary — deletion propagation (#4860)', () => {
  test('deletes a book locally when a peer tombstoned it', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async (p) =>
        p.endsWith('library.json')
          ? JSON.stringify(makeIndex([makeBook('h1', { updatedAt: 100, deletedAt: 200 })]))
          : null,
      captured,
    });
    const deleteBookLocally = vi.fn<(b: Book) => Promise<void>>(async () => {});
    const store = fakeStore({ deleteBookLocally });

    const res = await new FileSyncEngine(provider, store).syncLibrary(
      [makeBook('h1', { updatedAt: 100 })],
      { strategy: 'silent', syncBooks: false, deviceId: 'd' },
    );

    expect(deleteBookLocally).toHaveBeenCalledTimes(1);
    expect(deleteBookLocally.mock.calls[0]![0].hash).toBe('h1');
    expect(deleteBookLocally.mock.calls[0]![0].deletedAt).toBe(200);
    expect(res.booksDeleted).toBe(1);

    // The tombstone must be carried into the re-pushed index.
    const idx = libraryWrite(captured);
    expect(idx).toBeDefined();
    const parsed = JSON.parse(idx!.body) as RemoteLibraryIndex;
    const h1 = parsed.books.find((b) => b.hash === 'h1');
    expect(h1?.deletedAt).toBe(200);
  });

  test('does not re-push the config of a book it just peer-deleted', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async (p) =>
        p.endsWith('library.json')
          ? JSON.stringify(makeIndex([makeBook('h1', { updatedAt: 100, deletedAt: 200 })]))
          : p.endsWith('config.json')
            ? JSON.stringify({ schemaVersion: 1, bookHash: 'h1', config: {}, booknotes: [] })
            : null,
      captured,
    });
    // The book file is still on disk after a 'local' delete removes the copy, so
    // loadConfig returns a real config — the push loop must still skip it.
    const store = fakeStore({
      loadConfig: async () => ({ updatedAt: 1, booknotes: [] }),
      loadBookFile: async () => ({ bytes: new ArrayBuffer(8), size: 8 }),
    });

    const res = await new FileSyncEngine(provider, store).syncLibrary(
      [makeBook('h1', { updatedAt: 100 })],
      { strategy: 'silent', syncBooks: true, deviceId: 'd' },
    );

    expect(res.booksDeleted).toBe(1);
    expect(res.configsUploaded).toBe(0);
    expect(res.filesUploaded).toBe(0);
    expect(captured.writes.filter((w) => w.path.endsWith('config.json'))).toHaveLength(0);
  });

  test('does not delete locally when the local copy was edited after the deletion', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async (p) =>
        p.endsWith('library.json')
          ? JSON.stringify(makeIndex([makeBook('h1', { updatedAt: 50, deletedAt: 100 })]))
          : null,
      captured,
    });
    const deleteBookLocally = vi.fn<(b: Book) => Promise<void>>(async () => {});
    const store = fakeStore({ deleteBookLocally });

    const res = await new FileSyncEngine(provider, store).syncLibrary(
      // Local edit (updatedAt 200) is newer than the remote deletion (100).
      [makeBook('h1', { updatedAt: 200 })],
      { strategy: 'silent', syncBooks: false, deviceId: 'd' },
    );

    expect(deleteBookLocally).not.toHaveBeenCalled();
    expect(res.booksDeleted).toBe(0);
  });

  test('publishes only the tombstone even with old delete authorization', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async () => null, // fresh remote index
      list: async (path: string) =>
        path.endsWith('/books')
          ? [{ name: 'h1', path: '/Readest/books/h1', isDirectory: true }]
          : [],
      captured,
    });
    const store = fakeStore();

    const deleted = makeBook('h1', {
      updatedAt: 100,
      deletedAt: 100,
      fileSyncDeletionRequestedAt: 100,
    });

    await new FileSyncEngine(provider, store).syncLibrary([deleted], {
      strategy: 'silent',
      syncBooks: true,
      deviceId: 'd',
    });

    expect(captured.deletedDirs).toEqual([]);
    const pushed = JSON.parse(libraryWrite(captured)!.body) as RemoteLibraryIndex;
    expect(
      pushed.books.find((book) => book.hash === 'h1')?.fileSyncDeletionRequestedAt,
    ).toBeUndefined();
  });

  test('does not GC provider bytes for an ambiguous tombstone without explicit file-delete intent (#5695)', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async () => null,
      list: async (path: string) =>
        path.endsWith('/books')
          ? [{ name: 'h1', path: '/Readest/books/h1', isDirectory: true }]
          : [],
      captured,
    });

    await new FileSyncEngine(provider, fakeStore()).syncLibrary(
      [makeBook('h1', { updatedAt: 100, deletedAt: 100 })],
      { strategy: 'silent', syncBooks: true, deviceId: 'd' },
    );

    // A library tombstone still hides the row, but it is not sufficient proof
    // that the user chose "Remove from Cloud & Device". Preserving bytes is the
    // safe default for older or accidentally-tombstoned rows.
    expect(captured.deletedDirs).toEqual([]);
  });

  test('does not GC provider bytes when delete authorization belongs to an older tombstone', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async () => null,
      list: async (path: string) =>
        path.endsWith('/books')
          ? [{ name: 'h1', path: '/Readest/books/h1', isDirectory: true }]
          : [],
      captured,
    });

    await new FileSyncEngine(provider, fakeStore()).syncLibrary(
      [
        makeBook('h1', {
          updatedAt: 200,
          deletedAt: 200,
          fileSyncDeletionRequestedAt: 100,
        }),
      ],
      { strategy: 'silent', syncBooks: true, deviceId: 'd' },
    );

    expect(captured.deletedDirs).toEqual([]);
  });

  test('a newer live remote row revives an older tombstone instead of deleting the new provider copy', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const remoteLive = makeBook('h1', { updatedAt: 300, deletedAt: null });
    const provider = fakeProvider({
      readText: async (path: string) =>
        path.endsWith('library.json') ? JSON.stringify(makeIndex([remoteLive])) : null,
      list: async (path: string) =>
        path.endsWith('/books')
          ? [{ name: 'h1', path: '/Readest/books/h1', isDirectory: true }]
          : [
              {
                name: 'Revived.epub',
                path: '/Readest/books/h1/Revived.epub',
                isDirectory: false,
                size: 50,
              },
            ],
      captured,
    });
    const addBookToLibrary = vi.fn<(book: Book) => Promise<void>>(async () => {});

    await new FileSyncEngine(provider, fakeStore({ addBookToLibrary })).syncLibrary(
      [
        makeBook('h1', {
          updatedAt: 100,
          deletedAt: 100,
          fileSyncDeletionRequestedAt: 100,
        }),
      ],
      { strategy: 'silent', syncBooks: true, deviceId: 'd' },
    );

    expect(captured.deletedDirs).toEqual([]);
    expect(addBookToLibrary).toHaveBeenCalledWith(
      expect.objectContaining({
        hash: 'h1',
        deletedAt: null,
        downloadedAt: null,
      }),
    );
    expect(addBookToLibrary.mock.calls[0]![0].fileSyncDeletionRequestedAt).toBeFalsy();
  });

  test('does not GC a hash dir that is no longer on the server', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async () => null,
      list: async () => [], // the books dir is empty — nothing to GC
      captured,
    });
    const store = fakeStore();

    await new FileSyncEngine(provider, store).syncLibrary(
      [makeBook('h1', { updatedAt: 100, deletedAt: 100 })],
      { strategy: 'silent', syncBooks: true, deviceId: 'd' },
    );

    expect(captured.deletedDirs).toHaveLength(0);
  });

  test('preserves a remote tombstone for a book this device never had', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: async (p) =>
        p.endsWith('library.json')
          ? JSON.stringify(
              makeIndex([
                makeBook('h1', { updatedAt: 100 }),
                makeBook('h2', { updatedAt: 100, deletedAt: 300 }),
              ]),
            )
          : null,
      captured,
    });
    const store = fakeStore();

    // Local library only has h1; it has never seen h2. h1 is locally newer so
    // the run is dirty and the index gets re-pushed — the union must carry
    // h2's tombstone even though this device never materialised the book.
    await new FileSyncEngine(provider, store).syncLibrary([makeBook('h1', { updatedAt: 200 })], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'd',
    });

    const idx = libraryWrite(captured);
    expect(idx).toBeDefined();
    const parsed = JSON.parse(idx!.body) as RemoteLibraryIndex;
    const h2 = parsed.books.find((b) => b.hash === 'h2');
    expect(h2?.deletedAt).toBe(300);
  });
});

describe('FileSyncEngine.syncLibrary — a deleted book must stay deleted', () => {
  const bookDirListing = async (path: string) =>
    path.endsWith('/books')
      ? [{ name: 'h1', path: '/Readest/books/h1', isDirectory: true }]
      : [{ name: 'Book h1.epub', path: '/Readest/books/h1/Book h1.epub', isDirectory: false }];

  const indexOnly = (books: Book[]) => async (p: string) =>
    p.endsWith('library.json') ? JSON.stringify(makeIndex(books)) : null;

  test.each([
    ['with file-delete intent', { fileSyncDeletionRequestedAt: 200 }],
    ['without file-delete intent', {}],
  ])('a new device does not re-add a tombstoned book whose folder is still there (%s)', async (_name, intent) => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: indexOnly([makeBook('h1', { updatedAt: 200, deletedAt: 200, ...intent })]),
      list: bookDirListing,
      captured,
    });
    const addBookToLibrary = vi.fn<(b: Book) => Promise<void>>(async () => {});

    const res = await new FileSyncEngine(provider, fakeStore({ addBookToLibrary })).syncLibrary(
      [],
      { strategy: 'silent', syncBooks: true, deviceId: 'new' },
    );

    expect(addBookToLibrary).not.toHaveBeenCalled();
    expect(res.booksAdded).toBe(0);
  });

  test('the run after publishing a deletion lists again and retains the folder', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    let index = JSON.stringify(makeIndex([makeBook('h1', { updatedAt: 100 })]));
    const list = vi.fn(bookDirListing);
    const provider = fakeProvider({
      // A constant etag: only dropping the cached index can bring discovery back.
      head: async () => ({ etag: 'v1', size: 1 }),
      readText: async (p) => (p.endsWith('library.json') ? index : null),
      list,
      captured,
    });
    const engine = new FileSyncEngine(provider, fakeStore());
    const options = { strategy: 'silent' as const, syncBooks: false, deviceId: 'd' };
    const deleted = makeBook('h1', {
      updatedAt: 300,
      deletedAt: 300,
      fileSyncDeletionRequestedAt: 300,
    });

    // Warm the index cache with a run that has nothing to publish.
    await engine.syncLibrary([makeBook('h1', { updatedAt: 100 })], options);
    list.mockClear();
    captured.writes.length = 0;

    // The publishing run skips discovery, so it must not delete anything.
    await engine.syncLibrary([deleted], options);
    expect(list).not.toHaveBeenCalled();
    expect(captured.deletedDirs).toEqual([]);

    index = captured.writes.find((w) => w.path.endsWith('library.json'))!.body;
    await engine.syncLibrary([deleted], options);

    expect(captured.deletedDirs).toEqual([]);
  });

  test('send-only cannot republish a deletion older than a live remote row', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      readText: indexOnly([makeBook('h1', { updatedAt: 400 })]),
      captured,
    });
    await new FileSyncEngine(provider, fakeStore()).syncLibrary(
      [makeBook('h1', { updatedAt: 100, deletedAt: 100 }), makeBook('other')],
      { strategy: 'send', syncBooks: false, deviceId: 'd' },
    );
    const index: RemoteLibraryIndex = JSON.parse(libraryWrite(captured)!.body);
    const row = index.books.find((book) => book.hash === 'h1')!;
    expect(row.updatedAt).toBe(400);
    expect(row.deletedAt).toBeFalsy();
  });

  test.each([
    'silent',
    'receive',
  ] as const)('config-only revival advertises offline notes after %s', async (strategy) => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      list: async (path) =>
        path.endsWith('/h1')
          ? [{ name: 'config.json', path: path + '/config.json', isDirectory: false }]
          : [],
      readText: async (path) =>
        path.endsWith('library.json')
          ? JSON.stringify({
              ...makeIndex([makeBook('h1', { updatedAt: 400 })]),
              emptyDirs: ['h1'],
            })
          : JSON.stringify({
              schemaVersion: 1,
              bookHash: 'h1',
              updatedAt: 400,
              config: { updatedAt: 400 },
              booknotes: [{ id: 'peer', updatedAt: 400 }],
            }),
      captured,
    });
    const addBookToLibrary = vi.fn(),
      saveBookConfig = vi.fn();
    const store = fakeStore({
      addBookToLibrary,
      saveBookConfig,
      loadConfig: async () => ({
        updatedAt: 150,
        booknotes: [{ id: 'mine', updatedAt: 150 } as BookNote],
      }),
    });
    const engine = new FileSyncEngine(provider, store);
    const result = await engine.syncLibrary([makeBook('h1', { updatedAt: 100, deletedAt: 100 })], {
      strategy,
      syncBooks: false,
      deviceId: 'd',
    });
    expect(result.failures).toBe(0);
    expect(saveBookConfig.mock.calls[0]![1].booknotes).toHaveLength(2);
    const row = addBookToLibrary.mock.calls[0]![0];
    expect(row.uploadedAt).toBeNull();
    expect(row.updatedAt).toBeGreaterThan(400);
    if (strategy === 'receive') {
      expect(captured.writes).toEqual([]);
      await engine.syncLibrary([row], { strategy: 'silent', syncBooks: false, deviceId: 'd' });
    }
    const index: RemoteLibraryIndex = JSON.parse(libraryWrite(captured)!.body);
    expect(index.uploadedHashes).not.toContain('h1');
    expect(index.books[0]!.updatedAt).toBeGreaterThan(400);
    expect(
      JSON.parse(captured.writes.find((w) => w.path.endsWith('config.json'))!.body).booknotes,
    ).toHaveLength(2);
  });

  test('failed local config read keeps restoration pending without writing either config', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({
      list: bookDirListing,
      readText: indexOnly([makeBook('h1', { updatedAt: 400 })]),
      captured,
    });
    const saveBookConfig = vi.fn(),
      addBookToLibrary = vi.fn();
    const store = fakeStore({
      loadConfig: vi.fn().mockRejectedValue(Error('access denied')),
      saveBookConfig,
      addBookToLibrary,
    });
    const result = await new FileSyncEngine(provider, store).syncLibrary(
      [makeBook('h1', { updatedAt: 100, deletedAt: 100 })],
      { strategy: 'silent', syncBooks: false, deviceId: 'd' },
    );
    expect(result.failures).toBe(1);
    expect(result.failedBooks[0]?.reason).toContain('access denied');
    expect(saveBookConfig).not.toHaveBeenCalled();
    expect(addBookToLibrary).not.toHaveBeenCalled();
    expect(captured.writes.filter((w) => w.path.endsWith('config.json'))).toEqual([]);
    expect(captured.deletedDirs).toEqual([]);
  });

  test('restoration backs up a conflict, retries a failed upload and preserves both note sets', async () => {
    const row = makeBook('h1', { updatedAt: 400 });
    const tombstone = makeBook('h1', { updatedAt: 100, deletedAt: 100 });
    const note = (id: string, updatedAt: number) =>
      ({ id, note: id + updatedAt, updatedAt }) as BookNote;
    const retained: BookConfig = {
      updatedAt: 150,
      booknotes: [note('mine', 150), note('both', 150)],
    };
    let config = JSON.stringify({
      schemaVersion: 1,
      bookHash: 'h1',
      updatedAt: 400,
      config: { updatedAt: 400 },
      booknotes: [note('peer', 400), note('both', 400)],
    });
    let attempts = 0,
      reads = 0;
    const provider = fakeProvider({
      list: bookDirListing,
      readText: async (path) => {
        if (path.endsWith('library.json')) return JSON.stringify(makeIndex([row]));
        if (path.endsWith('config.json') && ++reads === 4) {
          const peer = JSON.parse(config);
          peer.booknotes.push(note('late', 500));
          config = JSON.stringify(peer);
        }
        return config;
      },
      writeText: async (path, body) => {
        if (!path.endsWith('config.json')) return;
        if (!attempts++) throw new Error('offline');
        config = body;
      },
    });
    const saveBookConfig = vi.fn(),
      addBookToLibrary = vi.fn(),
      preserveNoteRevisions = vi.fn();
    const store = {
      ...fakeStore({ loadConfig: async () => retained, saveBookConfig, addBookToLibrary }),
      preserveNoteRevisions,
    };
    const engine = new FileSyncEngine(provider, store);
    const options = { strategy: 'silent' as const, syncBooks: false, deviceId: 'device' };
    expect((await engine.syncLibrary([tombstone], options)).failures).toBe(1);
    expect(addBookToLibrary).not.toHaveBeenCalled();
    expect(saveBookConfig).not.toHaveBeenCalled();
    expect((await engine.syncLibrary([tombstone], options)).configsUploaded).toBe(1);
    expect(preserveNoteRevisions).toHaveBeenCalledWith(
      'h1',
      retained.booknotes,
      expect.arrayContaining([note('both', 400)]),
    );
    expect(JSON.parse(config).booknotes).toEqual(
      expect.arrayContaining([
        note('mine', 150),
        note('peer', 400),
        note('both', 400),
        note('late', 500),
      ]),
    );
    expect(saveBookConfig.mock.calls[0]![1].booknotes).toEqual(JSON.parse(config).booknotes);
  });

  test('two devices that deleted at different times settle on the newer tombstone', async () => {
    const row = (at: number) =>
      makeBook('h1', { updatedAt: at, deletedAt: at, fileSyncDeletionRequestedAt: at });
    const captured: Captured = { writes: [], deletedDirs: [] };
    // The device holding the older deletion syncs against the newer one.
    const provider = fakeProvider({ readText: indexOnly([row(400)]), captured });

    await new FileSyncEngine(provider, fakeStore()).syncLibrary([row(200)], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'd',
    });

    // Publishing 200 back would only make the two devices rewrite each other.
    const published = JSON.parse(libraryWrite(captured)!.body).books[0];
    expect(published.deletedAt).toBe(400);
    expect(published.fileSyncDeletionRequestedAt).toBeUndefined();
  });

  test('strips legacy file-delete intent when both deletions have the same time', async () => {
    const row = (intent?: number) =>
      makeBook('h1', { updatedAt: 400, deletedAt: 400, fileSyncDeletionRequestedAt: intent });
    const captured: Captured = { writes: [], deletedDirs: [] };
    const provider = fakeProvider({ readText: indexOnly([row(400)]), captured });

    await new FileSyncEngine(provider, fakeStore()).syncLibrary([row()], {
      strategy: 'silent',
      syncBooks: false,
      deviceId: 'd',
    });

    const published = JSON.parse(libraryWrite(captured)!.body).books[0];
    expect(published.deletedAt).toBe(400);
    expect(published.fileSyncDeletionRequestedAt).toBeUndefined();
  });

  test('keeps the listed folder when a newly published tombstone has no file-delete intent', async () => {
    const captured: Captured = { writes: [], deletedDirs: [] };
    const list = vi.fn(bookDirListing);
    const provider = fakeProvider({
      readText: indexOnly([makeBook('h1', { updatedAt: 100 })]),
      list,
      captured,
    });

    await new FileSyncEngine(provider, fakeStore()).syncLibrary(
      [makeBook('h1', { updatedAt: 300, deletedAt: 300 })],
      { strategy: 'silent', syncBooks: false, deviceId: 'd' },
    );

    expect(list).toHaveBeenCalled();
    expect(captured.deletedDirs).toEqual([]);
  });

  test('a book a peer re-imported after deleting it is still delivered to a new device', async () => {
    const provider = fakeProvider({
      readText: indexOnly([makeBook('h1', { updatedAt: 400, deletedAt: null })]),
      list: bookDirListing,
    });

    const res = await new FileSyncEngine(provider, fakeStore()).syncLibrary([], {
      strategy: 'silent',
      syncBooks: true,
      deviceId: 'new',
    });

    expect(res.booksAdded).toBe(1);
  });
});
