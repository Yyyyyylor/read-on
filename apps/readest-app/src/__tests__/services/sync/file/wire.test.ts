// @vitest-environment node
import { describe, expect, test } from 'vitest';
import {
  buildRemotePayload,
  isWireParseError,
  parseRemotePayload,
  parseRemoteLibraryIndex,
  stripDeviceLocalFields,
  WireParseError,
  type WireParseErrorCode,
  type WireParseTarget,
} from '@/services/sync/file/wire';
import type { Book, BookConfig } from '@/types/book';

const book = {
  hash: 'h1',
  metaHash: 'm1',
  format: 'EPUB',
  title: 'T',
  author: 'A',
  createdAt: 1,
  updatedAt: 1,
} as Book;

// Cast through unknown so a device-local field (viewSettings) can be present
// on the source config without fighting the BookConfig type — the point of
// the test is that it never reaches the wire.
const config = {
  updatedAt: 42,
  progress: [3, 10],
  location: 'loc',
  xpointer: 'xp',
  booknotes: [],
  viewSettings: { fontSize: 14 },
} as unknown as BookConfig;

describe('wire envelope (frozen)', () => {
  test('buildRemotePayload trims to reading state + stable header', () => {
    const p = buildRemotePayload(book, config, 'dev-1');
    expect(p.schemaVersion).toBe(1);
    expect(p.writerVersion).toBe('readest-webdav-1');
    expect(p.writerDeviceId).toBe('dev-1');
    expect(p.bookHash).toBe('h1');
    expect(p.metaHash).toBe('m1');
    expect(p.config).toEqual({ progress: [3, 10], location: 'loc', xpointer: 'xp', updatedAt: 42 });
    // Device-local fields never travel.
    expect('viewSettings' in p.config).toBe(false);
  });

  test('preserves a reserved Notebook record through the frozen wire envelope', () => {
    const notebookConfig: BookConfig = {
      ...config,
      booknotes: [
        {
          id: 'notebook',
          type: 'notebook',
          cfi: 'epubcfi(/6/2)',
          note: '# Notes',
          createdAt: 10,
          updatedAt: 20,
        },
      ],
    };

    const parsed = parseRemotePayload(
      JSON.stringify(buildRemotePayload(book, notebookConfig, 'dev-1')),
    );

    expect(parsed?.booknotes).toEqual(notebookConfig.booknotes);
  });

  // Issue #5716. The count stands in for the book's own page list, so it is
  // book data rather than a screen preference. It rides its own envelope key
  // instead of `config.viewSettings` so the generic scalar spread in
  // mergeBookConfig can never replace a peer's whole viewSettings object.
  test('buildRemotePayload carries the reference page count outside config', () => {
    const withCount = {
      ...config,
      viewSettings: { fontSize: 14, referencePageCount: 350 },
    } as unknown as BookConfig;
    const p = buildRemotePayload(book, withCount, 'dev-1');
    expect(p.referencePageCount).toBe(350);
    // Still never leaks the rest of viewSettings.
    expect('viewSettings' in p.config).toBe(false);
  });

  test('buildRemotePayload omits the count when the user never set one', () => {
    const p = buildRemotePayload(book, config, 'dev-1');
    expect(p.referencePageCount).toBeUndefined();
  });

  // Issue #8245: a book's own custom CSS travels with its clock, as literal
  // values, outside config so the scalar spread never replaces viewSettings.
  test('buildRemotePayload carries the book stylesheets and their clock outside config', () => {
    const withCSS = {
      ...config,
      viewSettings: {
        fontSize: 14,
        userStylesheet: 'img { display: none; }',
        userUIStylesheet: '',
        userStylesheetsUpdatedAt: 200,
      },
    } as unknown as BookConfig;
    const p = buildRemotePayload(book, withCSS, 'dev-1');
    expect(p.userStylesheets).toEqual({
      userStylesheet: 'img { display: none; }',
      userUIStylesheet: '',
      userStylesheetsUpdatedAt: 200,
    });
    expect('viewSettings' in p.config).toBe(false);
    expect(parseRemotePayload(JSON.stringify(p))?.userStylesheets).toEqual(p.userStylesheets);
  });

  test('buildRemotePayload omits the stylesheets of a book whose CSS was never applied', () => {
    const p = buildRemotePayload(book, config, 'dev-1');
    expect(p.userStylesheets).toBeUndefined();
  });

  test('buildRemotePayload carries the synced read-aloud packs outside config', () => {
    const withPacks = { ...config, ttsPacks: { webdav: ['3-a.mp3'] } } as BookConfig;
    const p = buildRemotePayload(book, withPacks, 'dev-1');
    expect(p.ttsPacks).toEqual({ webdav: ['3-a.mp3'] });
    // Outside config: the scalar spread in mergeBookConfig must never replace it.
    expect('ttsPacks' in p.config).toBe(false);
    expect(parseRemotePayload(JSON.stringify(p))?.ttsPacks).toEqual({ webdav: ['3-a.mp3'] });
  });

  const expectWireParseError = (
    fn: () => unknown,
    code: WireParseErrorCode,
    target: WireParseTarget,
    forbiddenSubstrings: string[] = [],
  ): WireParseError => {
    let caught: unknown;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(WireParseError);
    expect(isWireParseError(caught)).toBe(true);
    const err = caught as WireParseError;
    expect(err.name).toBe('WireParseError');
    expect(err.code).toBe(code);
    expect(err.target).toBe(target);
    expect(err.cause).toBeUndefined();
    const serialized = `${err.message}\n${JSON.stringify(err)}`;
    for (const secret of forbiddenSubstrings) {
      expect(serialized).not.toContain(secret);
    }
    return err;
  };

  test('parseRemotePayload returns null only for null and throws on empty / malformed / wrong schema', () => {
    expect(isWireParseError(new Error('plain'))).toBe(false);
    expect(isWireParseError(null)).toBe(false);
    expect(parseRemotePayload(null)).toBeNull();
    expect(parseRemotePayload(null, 'h1')).toBeNull();

    expectWireParseError(() => parseRemotePayload(''), 'EMPTY_PAYLOAD', 'book-config');
    expectWireParseError(() => parseRemotePayload('   \n\t '), 'EMPTY_PAYLOAD', 'book-config');
    expectWireParseError(
      () => parseRemotePayload('not json SECRET_HTML_TOKEN'),
      'INVALID_JSON',
      'book-config',
      ['SECRET_HTML_TOKEN', 'not json'],
    );
    expectWireParseError(
      () => parseRemotePayload('{"schemaVersion":1'),
      'INVALID_JSON',
      'book-config',
    );
    expectWireParseError(
      () => parseRemotePayload(JSON.stringify({ schemaVersion: 2, secret: 'SECRET_V2_NOTE' })),
      'UNSUPPORTED_SCHEMA_VERSION',
      'book-config',
      ['SECRET_V2_NOTE'],
    );
    expectWireParseError(
      () => parseRemotePayload(JSON.stringify({ schemaVersion: 0 })),
      'UNSUPPORTED_SCHEMA_VERSION',
      'book-config',
    );

    const raw = JSON.stringify(buildRemotePayload(book, config, 'd'));
    const ok = parseRemotePayload(raw);
    expect(ok?.bookHash).toBe('h1');
    const okWithExpected = parseRemotePayload(raw, 'h1');
    expect(okWithExpected?.bookHash).toBe('h1');
  });

  test('parseRemotePayload rejects mismatched expectedBookHash without leaking hashes', () => {
    const raw = JSON.stringify(
      buildRemotePayload({ ...book, hash: 'REMOTE_SECRET_HASH_1' }, config, 'd'),
    );
    expectWireParseError(
      () => parseRemotePayload(raw, 'EXPECTED_SECRET_HASH_2'),
      'BOOK_HASH_MISMATCH',
      'book-config',
      ['REMOTE_SECRET_HASH_1', 'EXPECTED_SECRET_HASH_2'],
    );
  });

  test('parseRemotePayload validates root, required containers, identifiers, timestamps, and optional fields', () => {
    const valid = buildRemotePayload(book, config, 'dev-1');

    // Non-object JSON roots (including JSON "null") never masquerade as absence.
    for (const nonObject of ['null', '[]', '123', '"hello"', 'true']) {
      expectWireParseError(() => parseRemotePayload(nonObject), 'INVALID_STRUCTURE', 'book-config');
    }

    // Missing or non-numeric schemaVersion.
    for (const badVersion of [undefined, null, '1', {}, []]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, schemaVersion: badVersion })),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }

    // Missing or blank bookHash.
    for (const badHash of [undefined, null, '', '   ', 42]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, bookHash: badHash })),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }

    // Invalid top-level updatedAt (including JSON overflow to Infinity).
    for (const badTs of [undefined, null, -1, '42', true, {}]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, updatedAt: badTs })),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }
    expectWireParseError(
      () =>
        parseRemotePayload(
          '{"schemaVersion":1,"bookHash":"h1","config":{},"booknotes":[],"updatedAt":1e309}',
        ),
      'INVALID_STRUCTURE',
      'book-config',
    );

    // Required containers: config object and booknotes array.
    for (const badConfig of [undefined, null, [], 'cfg', 123]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, config: badConfig })),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }
    for (const badConfigTs of [null, -1, '42', {}]) {
      expectWireParseError(
        () =>
          parseRemotePayload(
            JSON.stringify({ ...valid, config: { ...valid.config, updatedAt: badConfigTs } }),
          ),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }
    for (const badNotes of [undefined, null, {}, 'notes', 123]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, booknotes: badNotes })),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }

    // Booknote record shape, id, and timestamps.
    const baseNote = {
      id: 'n1',
      type: 'annotation',
      cfi: 'epubcfi(/6/2)',
      note: 'PRIVATE_NOTE_TEXT_999',
      createdAt: 10,
      updatedAt: 20,
    };
    for (const badNote of [
      null,
      'str',
      [],
      { ...baseNote, id: '' },
      { ...baseNote, id: '   ' },
      { ...baseNote, id: undefined },
      { ...baseNote, id: 123 },
      { ...baseNote, updatedAt: undefined },
      { ...baseNote, updatedAt: -1 },
      { ...baseNote, updatedAt: '20' },
      { ...baseNote, createdAt: null },
      { ...baseNote, createdAt: -5 },
      { ...baseNote, createdAt: '10' },
      { ...baseNote, deletedAt: -1 },
      { ...baseNote, deletedAt: '30' },
    ]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, booknotes: [badNote] })),
        'INVALID_STRUCTURE',
        'book-config',
        ['PRIVATE_NOTE_TEXT_999'],
      );
    }

    // Optional v1 envelope fields reject corrupt types.
    for (const patch of [
      { metaHash: 123 },
      { writerDeviceId: 123 },
      { writerVersion: 123 },
      { referencePageCount: -1 },
      { referencePageCount: '350' },
      { ttsPacks: null },
      { ttsPacks: [] },
      { ttsPacks: { webdav: [123] } },
      { userStylesheets: null },
      { userStylesheets: [] },
      { userStylesheets: { userStylesheet: 123 } },
      { userStylesheets: { userUIStylesheet: false } },
      { userStylesheets: { userStylesheetsUpdatedAt: -1 } },
      { userStylesheets: { userStylesheetsUpdatedAt: '200' } },
    ]) {
      expectWireParseError(
        () => parseRemotePayload(JSON.stringify({ ...valid, ...patch })),
        'INVALID_STRUCTURE',
        'book-config',
      );
    }
  });

  test('parseRemotePayload stays v1 compatible with minimal and additive payloads', () => {
    const legacyV1 = {
      schemaVersion: 1,
      bookHash: 'h1',
      config: {},
      booknotes: [
        {
          id: 'n1',
          type: 'bookmark',
          cfi: 'epubcfi(/6/2)',
          note: '',
          updatedAt: 0,
          deletedAt: null,
        },
        {
          id: 'n2',
          type: 'annotation',
          cfi: 'epubcfi(/6/4)',
          note: 'tombstone',
          createdAt: 10,
          updatedAt: 20,
          deletedAt: 30,
        },
      ],
      updatedAt: 0,
      futureAdditiveField: { enabled: true },
    };
    const parsed = parseRemotePayload(JSON.stringify(legacyV1), 'h1');
    expect(parsed).toEqual(legacyV1);
  });

  test('parseRemoteLibraryIndex returns null only for null and throws on empty / malformed / wrong schema', () => {
    expect(parseRemoteLibraryIndex(null)).toBeNull();

    expectWireParseError(() => parseRemoteLibraryIndex(''), 'EMPTY_PAYLOAD', 'library-index');
    expectWireParseError(
      () => parseRemoteLibraryIndex('  \r\n '),
      'EMPTY_PAYLOAD',
      'library-index',
    );
    expectWireParseError(
      () => parseRemoteLibraryIndex('{ SECRET_INDEX_BODY'),
      'INVALID_JSON',
      'library-index',
      ['SECRET_INDEX_BODY'],
    );
    expectWireParseError(
      () =>
        parseRemoteLibraryIndex(
          JSON.stringify({ schemaVersion: 9, books: [{ hash: 'h1', title: 'SECRET_TITLE' }] }),
        ),
      'UNSUPPORTED_SCHEMA_VERSION',
      'library-index',
      ['SECRET_TITLE'],
    );
    expectWireParseError(
      () => parseRemoteLibraryIndex(JSON.stringify({ schemaVersion: 0, books: [], updatedAt: 1 })),
      'UNSUPPORTED_SCHEMA_VERSION',
      'library-index',
    );

    const ok = parseRemoteLibraryIndex(
      JSON.stringify({ schemaVersion: 1, books: [book], updatedAt: 5 }),
    );
    expect(ok?.books).toHaveLength(1);
    expect(ok?.updatedAt).toBe(5);
  });

  test('parseRemoteLibraryIndex validates root, required containers, book hashes, timestamps, and optional arrays', () => {
    const validIndex = {
      schemaVersion: 1,
      books: [book],
      updatedAt: 5,
    };

    // Non-object JSON roots (including JSON "null") never return null.
    for (const nonObject of ['null', '[]', '123', '"idx"', 'false']) {
      expectWireParseError(
        () => parseRemoteLibraryIndex(nonObject),
        'INVALID_STRUCTURE',
        'library-index',
      );
    }

    // Missing or non-numeric schemaVersion.
    for (const badVersion of [undefined, null, '1', {}]) {
      expectWireParseError(
        () => parseRemoteLibraryIndex(JSON.stringify({ ...validIndex, schemaVersion: badVersion })),
        'INVALID_STRUCTURE',
        'library-index',
      );
    }

    // Invalid top-level updatedAt (including JSON overflow to Infinity).
    for (const badTs of [undefined, null, -1, '5', false]) {
      expectWireParseError(
        () => parseRemoteLibraryIndex(JSON.stringify({ ...validIndex, updatedAt: badTs })),
        'INVALID_STRUCTURE',
        'library-index',
      );
    }
    expectWireParseError(
      () => parseRemoteLibraryIndex('{"schemaVersion":1,"books":[],"updatedAt":1e309}'),
      'INVALID_STRUCTURE',
      'library-index',
    );

    // Invalid books container.
    for (const badBooks of [undefined, null, {}, 'books', 123]) {
      expectWireParseError(
        () => parseRemoteLibraryIndex(JSON.stringify({ ...validIndex, books: badBooks })),
        'INVALID_STRUCTURE',
        'library-index',
      );
    }

    // Invalid book record, hash, or timestamps (must not leak book title).
    const secretBook = { ...book, title: 'PRIVATE_BOOK_TITLE_789' };
    for (const badBook of [
      null,
      'h1',
      [],
      { ...secretBook, hash: undefined },
      { ...secretBook, hash: '' },
      { ...secretBook, hash: '   ' },
      { ...secretBook, hash: 123 },
      { ...secretBook, updatedAt: undefined },
      { ...secretBook, updatedAt: null },
      { ...secretBook, updatedAt: -1 },
      { ...secretBook, updatedAt: '1' },
      { ...secretBook, createdAt: null },
      { ...secretBook, createdAt: -1 },
      { ...secretBook, createdAt: '1' },
      { ...secretBook, deletedAt: -1 },
      { ...secretBook, deletedAt: '1' },
      { ...secretBook, groupUpdatedAt: '2' },
      { ...secretBook, readingStatusUpdatedAt: -5 },
      { ...secretBook, metadataUpdatedAt: {} },
      { ...secretBook, fileSyncDeletionRequestedAt: 'bad' },
    ]) {
      expectWireParseError(
        () => parseRemoteLibraryIndex(JSON.stringify({ ...validIndex, books: [badBook] })),
        'INVALID_STRUCTURE',
        'library-index',
        ['PRIVATE_BOOK_TITLE_789'],
      );
    }

    // Optional uploadedHashes / emptyDirs arrays reject corrupt shapes.
    for (const badList of [null, {}, 'h1', [123], [''], ['   ']]) {
      expectWireParseError(
        () => parseRemoteLibraryIndex(JSON.stringify({ ...validIndex, uploadedHashes: badList })),
        'INVALID_STRUCTURE',
        'library-index',
      );
      expectWireParseError(
        () => parseRemoteLibraryIndex(JSON.stringify({ ...validIndex, emptyDirs: badList })),
        'INVALID_STRUCTURE',
        'library-index',
      );
    }
  });

  test('parseRemoteLibraryIndex stays v1 compatible with empty, legacy, tombstone, and additive indexes', () => {
    const empty = parseRemoteLibraryIndex(
      JSON.stringify({ schemaVersion: 1, books: [], updatedAt: 0 }),
    );
    expect(empty).toEqual({ schemaVersion: 1, books: [], updatedAt: 0 });

    const additiveIndex = {
      schemaVersion: 1,
      books: [
        {
          hash: 'h1',
          title: 'Legacy',
          author: 'A',
          updatedAt: 10,
          deletedAt: null,
          groupUpdatedAt: null,
          metadataUpdatedAt: 9,
          readingStatusUpdatedAt: 8,
        },
        {
          hash: 'h2',
          title: 'Deleted',
          author: 'B',
          createdAt: 1,
          updatedAt: 20,
          deletedAt: 20,
          fileSyncDeletionRequestedAt: 20,
        },
      ],
      updatedAt: 20,
      uploadedHashes: ['h1'],
      emptyDirs: ['h3'],
      futureAdditiveField: 'v1-ext',
    };
    const parsed = parseRemoteLibraryIndex(JSON.stringify(additiveIndex));
    expect(parsed).toEqual(additiveIndex);
  });

  test('parseRemoteLibraryIndex preserves the optional uploadedHashes record (#4856)', () => {
    const parsed = parseRemoteLibraryIndex(
      JSON.stringify({ schemaVersion: 1, books: [book], updatedAt: 5, uploadedHashes: ['h1'] }),
    );
    expect(parsed?.uploadedHashes).toEqual(['h1']);
    // Legacy index without the field parses fine (treated as empty by the engine).
    const legacy = parseRemoteLibraryIndex(
      JSON.stringify({ schemaVersion: 1, books: [book], updatedAt: 5 }),
    );
    expect(legacy?.uploadedHashes).toBeUndefined();
  });

  // An offline Audiobookshelf download lives on this device only (#6256).
  test('stripDeviceLocalFields drops the offline-download stamp', () => {
    const stripped = stripDeviceLocalFields({ ...book, format: 'ABS', absDownloadedAt: 7 });
    expect(stripped).not.toHaveProperty('absDownloadedAt');
  });
});
