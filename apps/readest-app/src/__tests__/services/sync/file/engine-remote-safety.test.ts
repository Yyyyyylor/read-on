// @vitest-environment node
import { beforeEach, describe, expect, test, vi } from 'vitest';

import type { Book, BookConfig, BookNote } from '@/types/book';
import { FileSyncEngine } from '@/services/sync/file/engine';
import { FileSyncError, type FileSyncProvider } from '@/services/sync/file/provider';
import type { LocalStore } from '@/services/sync/file/localStore';
import type { RemoteBookConfig, RemoteLibraryIndex } from '@/services/sync/file/wire';

/**
 * Regression suite for remote-data safety in {@link FileSyncEngine}:
 *   - unreadable, corrupted, or schema-incompatible `library.json` must abort
 *     without writing anything back to the remote;
 *   - unreadable or corrupted per-book `config.json` must not overwrite the
 *     remote config or advance that book's cursor in `library.json` (in both
 *     manual two-way `'silent'` and `'send'` modes), and a subsequent
 *     incremental retry must succeed once the remote recovers;
 *   - direct `pushBookConfig` (reader auto-push) must refuse a corrupted or
 *     unreadable remote `config.json` and preserve distinct remote annotations.
 */

const LIBRARY_PATH = '/Readest/library.json';
const configPath = (hash: string) => `/Readest/books/${hash}/config.json`;

const makeLocalBook = (overrides: Partial<Book> = {}): Book => ({
  hash: 'h1',
  format: 'EPUB',
  title: 'Old Title',
  sourceTitle: 'Old Title',
  author: 'Old Author',
  createdAt: 1,
  updatedAt: 100,
  ...overrides,
});

const makeNote = (id: string, updatedAt: number, note = ''): BookNote => ({
  id,
  type: 'annotation',
  cfi: `cfi-${id}`,
  note,
  createdAt: updatedAt,
  updatedAt,
});

const makeRemoteIndex = (books: Book[], updatedAt = 100): RemoteLibraryIndex => ({
  schemaVersion: 1,
  updatedAt,
  books,
});

const makeRemoteConfig = (overrides: Partial<RemoteBookConfig> = {}): RemoteBookConfig => ({
  schemaVersion: 1,
  bookHash: 'h1',
  config: { updatedAt: 100 },
  booknotes: [],
  writerDeviceId: 'mobile',
  writerVersion: 'readest-webdav-1',
  updatedAt: 100,
  ...overrides,
});

const makeMemoryRemote = (initialFiles: Record<string, string> = {}) => {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const failReads = new Map<string, Error>();
  const writtenPaths: string[] = [];

  const provider: FileSyncProvider = {
    rootPath: '/',
    readText: vi.fn(async (path: string) => {
      const error = failReads.get(path);
      if (error) throw error;
      return files.get(path) ?? null;
    }),
    readBinary: vi.fn(async () => null),
    head: vi.fn(async (path: string) => {
      const body = files.get(path);
      return body !== undefined ? { size: body.length } : null;
    }),
    list: vi.fn(async () => []),
    writeText: vi.fn(async (path: string, body: string) => {
      writtenPaths.push(path);
      files.set(path, body);
    }),
    writeBinary: vi.fn(async (path: string) => {
      writtenPaths.push(path);
    }),
    ensureDir: vi.fn(async () => {}),
    deleteDir: vi.fn(async () => {}),
  };

  const readIndex = (): RemoteLibraryIndex => {
    const raw = files.get(LIBRARY_PATH);
    if (!raw) throw new Error('Expected remote library.json to exist');
    return JSON.parse(raw) as RemoteLibraryIndex;
  };

  const readConfig = (hash: string): RemoteBookConfig => {
    const raw = files.get(configPath(hash));
    if (!raw) throw new Error(`Expected remote config.json for ${hash} to exist`);
    return JSON.parse(raw) as RemoteBookConfig;
  };

  return { provider, files, failReads, writtenPaths, readIndex, readConfig };
};

const makeStore = (
  configsByHash: Record<string, BookConfig> = {},
  overrides: Partial<LocalStore> = {},
) => {
  const configs = new Map<string, BookConfig>(Object.entries(configsByHash));
  const savedConfigs = new Map<string, BookConfig>();

  const saveBookConfig = vi.fn(async (book: Book, config: BookConfig) => {
    savedConfigs.set(book.hash, config);
    configs.set(book.hash, config);
  });
  const addBookToLibrary = vi.fn(async () => {});
  const updateBookMetadata = vi.fn(async () => {});
  const deleteBookLocally = vi.fn(async () => {});
  const markBooksUploaded = vi.fn(async () => {});

  const store: LocalStore = {
    loadConfig: vi.fn(async (book: Book) => configs.get(book.hash) ?? null),
    saveBookConfig,
    loadBookFile: vi.fn(async () => null),
    resolveLocalBookPath: vi.fn(async () => null),
    saveBookFile: vi.fn(async () => {}),
    prepareLocalBookPath: vi.fn(async () => '/local/path'),
    loadBookCover: vi.fn(async () => null),
    saveBookCover: vi.fn(async () => {}),
    addBookToLibrary,
    updateBookMetadata,
    deleteBookLocally,
    markBooksUploaded,
    ...overrides,
  };

  return {
    store,
    savedConfigs,
    saveBookConfig,
    addBookToLibrary,
    updateBookMetadata,
    deleteBookLocally,
    markBooksUploaded,
  };
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('FileSyncEngine library.json safety', () => {
  test.each([
    'silent',
    'send',
  ] as const)('refuses to write anything when library.json read fails (strategy: %s)', async (strategy) => {
    const remoteIndexRaw = JSON.stringify(
      makeRemoteIndex([
        makeLocalBook({ hash: 'h1', updatedAt: 100 }),
        makeLocalBook({ hash: 'peer', title: 'Peer Book', updatedAt: 100 }),
      ]),
    );
    const remoteConfigRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h1',
        config: { updatedAt: 100, progress: [20, 100] },
        booknotes: [makeNote('remote-note', 100, 'from mobile')],
      }),
    );
    const remote = makeMemoryRemote({
      [LIBRARY_PATH]: remoteIndexRaw,
      [configPath('h1')]: remoteConfigRaw,
    });
    remote.failReads.set(LIBRARY_PATH, new FileSyncError('upstream unavailable', 'NETWORK', 503));

    const localBook = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const local = makeStore({
      h1: { updatedAt: 200, progress: [60, 100], booknotes: [makeNote('local-note', 200)] },
    });

    const engine = new FileSyncEngine(remote.provider, local.store);
    await expect(
      engine.syncLibrary([localBook], { strategy, syncBooks: false, deviceId: 'pc' }),
    ).rejects.toThrow();

    expect(remote.provider.writeText).not.toHaveBeenCalled();
    expect(remote.provider.writeBinary).not.toHaveBeenCalled();
    expect(remote.provider.deleteDir).not.toHaveBeenCalled();
    expect(remote.files.get(LIBRARY_PATH)).toBe(remoteIndexRaw);
    expect(remote.files.get(configPath('h1'))).toBe(remoteConfigRaw);
    expect(local.saveBookConfig).not.toHaveBeenCalled();
    expect(local.updateBookMetadata).not.toHaveBeenCalled();
    expect(local.addBookToLibrary).not.toHaveBeenCalled();
    expect(local.deleteBookLocally).not.toHaveBeenCalled();
  });

  test.each([
    'silent',
    'send',
  ] as const)('refuses to write anything when library.json is corrupted JSON (strategy: %s)', async (strategy) => {
    const corruptIndexRaw = '{"schemaVersion":1,"books":[';
    const remoteConfigRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h1',
        config: { updatedAt: 100, progress: [20, 100] },
        booknotes: [makeNote('remote-note', 100, 'from mobile')],
      }),
    );
    const remote = makeMemoryRemote({
      [LIBRARY_PATH]: corruptIndexRaw,
      [configPath('h1')]: remoteConfigRaw,
    });

    const localBook = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const local = makeStore({
      h1: { updatedAt: 200, progress: [60, 100], booknotes: [makeNote('local-note', 200)] },
    });

    const engine = new FileSyncEngine(remote.provider, local.store);
    await expect(
      engine.syncLibrary([localBook], { strategy, syncBooks: false, deviceId: 'pc' }),
    ).rejects.toThrow();

    expect(remote.provider.writeText).not.toHaveBeenCalled();
    expect(remote.provider.writeBinary).not.toHaveBeenCalled();
    expect(remote.provider.deleteDir).not.toHaveBeenCalled();
    expect(remote.files.get(LIBRARY_PATH)).toBe(corruptIndexRaw);
    expect(remote.files.get(configPath('h1'))).toBe(remoteConfigRaw);
    expect(local.saveBookConfig).not.toHaveBeenCalled();
    expect(local.updateBookMetadata).not.toHaveBeenCalled();
    expect(local.addBookToLibrary).not.toHaveBeenCalled();
    expect(local.deleteBookLocally).not.toHaveBeenCalled();
  });

  test.each([
    'silent',
    'send',
  ] as const)('refuses to write anything when library.json has an incompatible schemaVersion (strategy: %s)', async (strategy) => {
    const futureIndexRaw = JSON.stringify({
      schemaVersion: 2,
      books: [makeLocalBook({ hash: 'peer', title: 'Future Book', updatedAt: 500 })],
      updatedAt: 500,
    });
    const remoteConfigRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h1',
        config: { updatedAt: 100, progress: [20, 100] },
        booknotes: [makeNote('remote-note', 100, 'from mobile')],
      }),
    );
    const remote = makeMemoryRemote({
      [LIBRARY_PATH]: futureIndexRaw,
      [configPath('h1')]: remoteConfigRaw,
    });

    const localBook = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const local = makeStore({
      h1: { updatedAt: 200, progress: [60, 100], booknotes: [makeNote('local-note', 200)] },
    });

    const engine = new FileSyncEngine(remote.provider, local.store);
    await expect(
      engine.syncLibrary([localBook], { strategy, syncBooks: false, deviceId: 'pc' }),
    ).rejects.toThrow();

    expect(remote.provider.writeText).not.toHaveBeenCalled();
    expect(remote.provider.writeBinary).not.toHaveBeenCalled();
    expect(remote.provider.deleteDir).not.toHaveBeenCalled();
    expect(remote.files.get(LIBRARY_PATH)).toBe(futureIndexRaw);
    expect(remote.files.get(configPath('h1'))).toBe(remoteConfigRaw);
    expect(local.saveBookConfig).not.toHaveBeenCalled();
    expect(local.updateBookMetadata).not.toHaveBeenCalled();
    expect(local.addBookToLibrary).not.toHaveBeenCalled();
    expect(local.deleteBookLocally).not.toHaveBeenCalled();
  });

  test.each([
    ['corrupted JSON', '{"schemaVersion":1,"books":['],
    ['incompatible schemaVersion', JSON.stringify({ schemaVersion: 2, books: [], updatedAt: 500 })],
  ] as const)('also refuses to overwrite library.json during fullSync on %s', async (_label, rawIndex) => {
    const remote = makeMemoryRemote({ [LIBRARY_PATH]: rawIndex });
    const localBook = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const local = makeStore({
      h1: { updatedAt: 200, progress: [60, 100], booknotes: [makeNote('local-note', 200)] },
    });

    const engine = new FileSyncEngine(remote.provider, local.store);
    await expect(
      engine.syncLibrary([localBook], {
        strategy: 'silent',
        syncBooks: false,
        fullSync: true,
        deviceId: 'pc',
      }),
    ).rejects.toThrow();

    expect(remote.provider.writeText).not.toHaveBeenCalled();
    expect(remote.files.get(LIBRARY_PATH)).toBe(rawIndex);
  });
});

describe('FileSyncEngine per-book config.json safety', () => {
  test.each([
    'silent',
    'send',
  ] as const)('does not overwrite remote config or advance book cursor when config.json read fails, and retries cleanly (strategy: %s)', async (strategy) => {
    const remoteH1ConfigRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h1',
        config: { updatedAt: 150, progress: [40, 100], location: 'remote-loc' },
        booknotes: [makeNote('remote-note', 150, 'from mobile')],
        updatedAt: 150,
      }),
    );
    const remoteH2ConfigRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h2',
        config: { updatedAt: 100, progress: [5, 100] },
        booknotes: [],
        updatedAt: 100,
      }),
    );
    const remote = makeMemoryRemote({
      [LIBRARY_PATH]: JSON.stringify(
        makeRemoteIndex([
          makeLocalBook({ hash: 'h1', title: 'Book 1', updatedAt: 100 }),
          makeLocalBook({ hash: 'h2', title: 'Book 2', updatedAt: 100 }),
        ]),
      ),
      [configPath('h1')]: remoteH1ConfigRaw,
      [configPath('h2')]: remoteH2ConfigRaw,
    });
    remote.failReads.set(configPath('h1'), new FileSyncError('transient timeout', 'NETWORK', 503));

    const localH1 = makeLocalBook({ hash: 'h1', title: 'Book 1', updatedAt: 200 });
    const localH2 = makeLocalBook({ hash: 'h2', title: 'Book 2', updatedAt: 200 });
    const local = makeStore({
      h1: {
        updatedAt: 200,
        progress: [60, 100],
        location: 'local-loc',
        booknotes: [makeNote('local-note', 200, 'from pc')],
      },
      h2: {
        updatedAt: 200,
        progress: [15, 100],
        booknotes: [makeNote('h2-note', 200)],
      },
    });

    const engine = new FileSyncEngine(remote.provider, local.store);
    const first = await engine.syncLibrary([localH1, localH2], {
      strategy,
      syncBooks: false,
      deviceId: 'pc',
    });

    expect(first.failures).toBe(1);
    expect(first.configsUploaded).toBe(1);
    expect(first.failedBooks).toEqual([
      expect.objectContaining({ hash: 'h1', phase: 'upload-config' }),
    ]);
    expect(remote.writtenPaths).not.toContain(configPath('h1'));
    expect(remote.files.get(configPath('h1'))).toBe(remoteH1ConfigRaw);

    const indexAfterFirst = remote.readIndex();
    expect(indexAfterFirst.books.find((b) => b.hash === 'h1')?.updatedAt).toBe(100);
    expect(indexAfterFirst.books.find((b) => b.hash === 'h2')?.updatedAt).toBe(200);

    // Clear the transient read error; an incremental retry must pick h1 back
    // up because its cursor was held at 100, and skip already-synced h2.
    remote.failReads.delete(configPath('h1'));
    remote.writtenPaths.length = 0;

    const retry = await engine.syncLibrary([localH1, localH2], {
      strategy,
      syncBooks: false,
      deviceId: 'pc',
    });

    expect(retry.failures).toBe(0);
    expect(retry.failedBooks).toEqual([]);
    expect(retry.configsUploaded).toBe(1);
    expect(remote.writtenPaths).toContain(configPath('h1'));
    expect(remote.writtenPaths).not.toContain(configPath('h2'));

    const pushedH1 = remote.readConfig('h1');
    expect(pushedH1.config.progress).toEqual([60, 100]);
    if (strategy === 'silent') {
      expect(pushedH1.booknotes.map((n) => n.id).sort()).toEqual(['local-note', 'remote-note']);
      expect(
        local.savedConfigs
          .get('h1')
          ?.booknotes?.map((n) => n.id)
          .sort(),
      ).toEqual(['local-note', 'remote-note']);
    } else {
      expect(pushedH1.booknotes.map((n) => n.id)).toContain('local-note');
    }
    expect(remote.readIndex().books.find((b) => b.hash === 'h1')?.updatedAt).toBe(200);
  });

  test.each([
    'silent',
    'send',
  ] as const)('does not overwrite remote config or advance book cursor when config.json is corrupted, and retries cleanly after repair (strategy: %s)', async (strategy) => {
    const corruptH1ConfigRaw = '{"schemaVersion":1,"bookHash":"h1","config":{';
    const remoteH2ConfigRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h2',
        config: { updatedAt: 100, progress: [5, 100] },
        booknotes: [],
        updatedAt: 100,
      }),
    );
    const remote = makeMemoryRemote({
      [LIBRARY_PATH]: JSON.stringify(
        makeRemoteIndex([
          makeLocalBook({ hash: 'h1', title: 'Book 1', updatedAt: 100 }),
          makeLocalBook({ hash: 'h2', title: 'Book 2', updatedAt: 100 }),
        ]),
      ),
      [configPath('h1')]: corruptH1ConfigRaw,
      [configPath('h2')]: remoteH2ConfigRaw,
    });

    const localH1 = makeLocalBook({ hash: 'h1', title: 'Book 1', updatedAt: 200 });
    const localH2 = makeLocalBook({ hash: 'h2', title: 'Book 2', updatedAt: 200 });
    const local = makeStore({
      h1: {
        updatedAt: 200,
        progress: [60, 100],
        location: 'local-loc',
        booknotes: [makeNote('local-note', 200, 'from pc')],
      },
      h2: {
        updatedAt: 200,
        progress: [15, 100],
        booknotes: [makeNote('h2-note', 200)],
      },
    });

    const engine = new FileSyncEngine(remote.provider, local.store);
    const first = await engine.syncLibrary([localH1, localH2], {
      strategy,
      syncBooks: false,
      deviceId: 'pc',
    });

    expect(first.failures).toBe(1);
    expect(first.configsUploaded).toBe(1);
    expect(first.failedBooks).toEqual([
      expect.objectContaining({ hash: 'h1', phase: 'upload-config' }),
    ]);
    expect(remote.writtenPaths).not.toContain(configPath('h1'));
    expect(remote.files.get(configPath('h1'))).toBe(corruptH1ConfigRaw);

    const indexAfterFirst = remote.readIndex();
    expect(indexAfterFirst.books.find((b) => b.hash === 'h1')?.updatedAt).toBe(100);
    expect(indexAfterFirst.books.find((b) => b.hash === 'h2')?.updatedAt).toBe(200);

    // Repair remote config.json; incremental retry must now succeed and
    // advance h1's cursor.
    remote.files.set(
      configPath('h1'),
      JSON.stringify(
        makeRemoteConfig({
          bookHash: 'h1',
          config: { updatedAt: 150, progress: [40, 100], location: 'remote-loc' },
          booknotes: [makeNote('remote-note', 150, 'from mobile')],
          updatedAt: 150,
        }),
      ),
    );
    remote.writtenPaths.length = 0;

    const retry = await engine.syncLibrary([localH1, localH2], {
      strategy,
      syncBooks: false,
      deviceId: 'pc',
    });

    expect(retry.failures).toBe(0);
    expect(retry.failedBooks).toEqual([]);
    expect(retry.configsUploaded).toBe(1);
    expect(remote.writtenPaths).toContain(configPath('h1'));
    expect(remote.writtenPaths).not.toContain(configPath('h2'));

    const pushedH1 = remote.readConfig('h1');
    expect(pushedH1.config.progress).toEqual([60, 100]);
    if (strategy === 'silent') {
      expect(pushedH1.booknotes.map((n) => n.id).sort()).toEqual(['local-note', 'remote-note']);
    } else {
      expect(pushedH1.booknotes.map((n) => n.id)).toContain('local-note');
    }
    expect(remote.readIndex().books.find((b) => b.hash === 'h1')?.updatedAt).toBe(200);
  });
});

describe('FileSyncEngine.pushBookConfig direct auto-push safety', () => {
  test('rejects without overwriting when remote config.json is corrupted', async () => {
    const corruptRaw = '{"schemaVersion":1,"bookHash":"h1","booknotes":[';
    const remote = makeMemoryRemote({ [configPath('h1')]: corruptRaw });
    const local = makeStore();
    const book = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const localConfig: BookConfig = {
      updatedAt: 200,
      progress: [60, 100],
      location: 'local-loc',
      booknotes: [makeNote('local-note', 200, 'from pc')],
    };

    const engine = new FileSyncEngine(remote.provider, local.store);
    await expect(engine.pushBookConfig(book, localConfig, 'pc')).rejects.toThrow();

    expect(remote.provider.writeText).not.toHaveBeenCalled();
    expect(remote.files.get(configPath('h1'))).toBe(corruptRaw);
  });

  test('rejects without overwriting when reading remote config.json fails', async () => {
    const remoteRaw = JSON.stringify(
      makeRemoteConfig({
        bookHash: 'h1',
        config: { updatedAt: 150, progress: [40, 100] },
        booknotes: [makeNote('remote-note', 150, 'from mobile')],
        updatedAt: 150,
      }),
    );
    const remote = makeMemoryRemote({ [configPath('h1')]: remoteRaw });
    remote.failReads.set(configPath('h1'), new FileSyncError('network timeout', 'NETWORK', 503));
    const local = makeStore();
    const book = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const localConfig: BookConfig = {
      updatedAt: 200,
      progress: [60, 100],
      booknotes: [makeNote('local-note', 200, 'from pc')],
    };

    const engine = new FileSyncEngine(remote.provider, local.store);
    await expect(engine.pushBookConfig(book, localConfig, 'pc')).rejects.toThrow();

    expect(remote.provider.writeText).not.toHaveBeenCalled();
    expect(remote.files.get(configPath('h1'))).toBe(remoteRaw);
  });

  test('preserves distinct remote annotations instead of clobbering them on direct push', async () => {
    const remote = makeMemoryRemote({
      [configPath('h1')]: JSON.stringify(
        makeRemoteConfig({
          bookHash: 'h1',
          config: { updatedAt: 150, progress: [40, 100], location: 'remote-loc' },
          booknotes: [makeNote('remote-note', 150, 'highlight from mobile')],
          updatedAt: 150,
        }),
      ),
    });
    const local = makeStore();
    const book = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const localConfig: BookConfig = {
      updatedAt: 200,
      progress: [60, 100],
      location: 'local-loc',
      booknotes: [makeNote('local-note', 200, 'highlight from pc')],
    };

    const engine = new FileSyncEngine(remote.provider, local.store);
    await engine.pushBookConfig(book, localConfig, 'pc');

    const pushed = remote.readConfig('h1');
    expect(pushed.booknotes.map((n) => n.id).sort()).toEqual(['local-note', 'remote-note']);
    expect(pushed.booknotes.find((n) => n.id === 'remote-note')?.note).toBe(
      'highlight from mobile',
    );
    expect(pushed.booknotes.find((n) => n.id === 'local-note')?.note).toBe('highlight from pc');
    expect(pushed.config.progress).toEqual([60, 100]);
    expect(pushed.config.location).toBe('local-loc');
  });

  test('writes local config normally when remote config.json is absent (404)', async () => {
    const remote = makeMemoryRemote();
    const local = makeStore();
    const book = makeLocalBook({ hash: 'h1', updatedAt: 200 });
    const localConfig: BookConfig = {
      updatedAt: 200,
      progress: [60, 100],
      location: 'local-loc',
      booknotes: [makeNote('local-note', 200, 'highlight from pc')],
    };

    const engine = new FileSyncEngine(remote.provider, local.store);
    await engine.pushBookConfig(book, localConfig, 'pc');

    const pushed = remote.readConfig('h1');
    expect(pushed.booknotes.map((n) => n.id)).toEqual(['local-note']);
    expect(pushed.config.progress).toEqual([60, 100]);
    expect(pushed.config.location).toBe('local-loc');
  });
});
