// @vitest-environment happy-dom
import React from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { Book } from '@/types/book';
import type { SystemSettings } from '@/types/settings';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useLibraryStore } from '@/store/libraryStore';

// The real save helper runs, so the field shows what the store then hashes.
const saveLibraryBooks = vi.fn(async () => {});
const envConfig = { getAppService: vi.fn(async () => ({ saveLibraryBooks })) };

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
vi.mock('@/hooks/useCloudSyncStatus', () => ({ useCloudSyncStatus: () => ({ providers: [] }) }));
vi.mock('@/components/Dialog', () => ({
  default: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) =>
    isOpen ? <div role='dialog'>{children}</div> : null,
}));

import SyncInfoDialog from '@/app/reader/components/SyncInfoDialog';

const makeBook = (kosyncFilename?: string): Book =>
  ({
    hash: 'h1',
    format: 'EPUB',
    title: 'My Book',
    author: 'Jane Doe',
    originalFilename: 'server-name.epub',
    metadata: { title: 'My Book', author: [{ name: 'Jane Doe' }], language: 'en', kosyncFilename },
    createdAt: 1,
    updatedAt: 1,
  }) as unknown as Book;

const setUp = (kosync: Partial<SystemSettings['kosync']>, book = makeBook()) => {
  useSettingsStore.setState({
    settings: {
      kosync: {
        enabled: true,
        checksumMethod: 'filename',
        filenameFormat: 'author-title',
        ...kosync,
      },
    },
  } as never);
  useLibraryStore.getState().setLibrary([book]);
  useBookDataStore.setState({
    booksData: {
      h1: { id: 'h1', book, file: null, config: null, bookDoc: null, isFixedLayout: false },
    },
  });
  render(<SyncInfoDialog isOpen bookKey='h1-view1' metadata={book.metadata} onClose={vi.fn()} />);
};

beforeEach(() => {
  saveLibraryBooks.mockClear();
});

const ownName = () => useBookDataStore.getState().getBookData('h1')!.book!.metadata?.kosyncFilename;
const syncIn = (name: string) =>
  act(() => {
    useBookDataStore.setState((state) => ({
      booksData: { h1: { ...state.booksData['h1']!, book: makeBook(name) } },
    }));
  });

afterEach(() => {
  cleanup();
});

describe('SyncInfoDialog KOSync file name (#7864)', () => {
  test('hides the filename editor even with legacy filename checksums', () => {
    setUp({});
    expect(screen.queryByRole('textbox', { name: 'File Name' })).toBeNull();
    expect(saveLibraryBooks).not.toHaveBeenCalled();
  });
  test.each([
    ['File Content checksums', { checksumMethod: 'binary' as const }],
    ['KOSync off', { enabled: false }],
  ])('has no file name row with %s', (_label, kosync) => {
    setUp(kosync);
    expect(screen.queryByRole('textbox', { name: 'File Name' })).toBeNull();
  });

  test.each([
    'Old name.epub',
    undefined,
  ])('leaves incoming legacy metadata alone (previous %s)', (previous) => {
    setUp({}, makeBook(previous));
    syncIn('Synced name.epub');
    expect(screen.queryByRole('textbox', { name: 'File Name' })).toBeNull();
    expect(ownName()).toBe('Synced name.epub');
    expect(saveLibraryBooks).not.toHaveBeenCalled();
  });
  test('never overwrites a stored filename with a template', () => {
    setUp({}, makeBook('Doe, Jane - My Book.epub'));
    for (const name of ['Original', 'Author - Title'])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(ownName()).toBe('Doe, Jane - My Book.epub');
    expect(saveLibraryBooks).not.toHaveBeenCalled();
  });
});
