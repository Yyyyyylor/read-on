// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { SystemSettings } from '@/types/settings';

// A stale cloud callback must never overwrite a freshly connected WebDAV library.
const h = vi.hoisted(() => {
  const baseSettings = (): SystemSettings =>
    ({
      version: 1,
      keepLogin: true,
      lastSyncedAtBooks: 0,
      lastSyncedAtConfigs: 0,
      lastSyncedAtNotes: 0,
      webdav: {
        enabled: false,
        serverUrl: '',
        username: '',
        password: '',
        rootPath: '/',
      },
    }) as unknown as SystemSettings;

  // The live store object. `settings` is reassigned (new ref) to model a
  // component calling setSettings with a fresh object, exactly like the
  // WebDAV connect handler does.
  const storeState = {
    settings: baseSettings(),
    setSettings: vi.fn((s: SystemSettings) => {
      storeState.settings = s;
    }),
    saveSettings: vi.fn(async (_env: unknown, _settings: SystemSettings) => {}),
  };

  return { baseSettings, storeState };
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: { id: 'env' } }),
}));

const syncClientMock = vi.hoisted(() => ({
  pullChanges: vi.fn(),
  pushChanges: vi.fn(async () => ({ books: null, configs: null, notes: null })),
}));

vi.mock('@/context/SyncContext', () => ({
  useSyncContext: () => ({ syncClient: syncClientMock }),
}));

vi.mock('@/services/sync/syncCategories', () => ({
  isSyncCategoryEnabled: () => true,
}));

vi.mock('@/store/settingsStore', () => {
  const useSettingsStore = ((selector?: (s: typeof h.storeState) => unknown) =>
    selector ? selector(h.storeState) : h.storeState) as unknown as {
    (): typeof h.storeState;
    getState: () => typeof h.storeState;
  };
  useSettingsStore.getState = () => h.storeState;
  return { useSettingsStore };
});

vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => ({ getConfig: () => null, setConfig: vi.fn() }),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({ setIsSyncing: vi.fn() }),
}));

vi.mock('@/utils/nav', () => ({ navigateToLogin: vi.fn() }));

vi.mock('@/utils/transform', () => ({
  transformBookFromDB: (x: unknown) => x,
  transformBookNoteFromDB: (x: unknown) => x,
  transformBookConfigFromDB: (x: unknown) => x,
}));

import { useSync } from '@/hooks/useSync';

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => {
  h.storeState.settings = h.baseSettings();
  h.storeState.setSettings.mockClear();
  h.storeState.saveSettings.mockClear();
  syncClientMock.pullChanges.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('useSync pull persistence (issue #4780)', () => {
  test('a stale cloud pull cannot write over a new WebDAV connection', async () => {
    const { result } = renderHook(() => useSync());
    const pull = result.current.pullChanges;
    const connected = h.baseSettings();
    connected.webdav = {
      enabled: true,
      serverUrl: 'https://dav.example.com',
      username: 'alice',
      password: 'secret',
      rootPath: '/',
    } as SystemSettings['webdav'];
    h.storeState.settings = connected;

    await act(async () => {
      await pull('books', 0, vi.fn(), vi.fn());
      await flush();
    });
    expect(syncClientMock.pullChanges).not.toHaveBeenCalled();
    expect(h.storeState.saveSettings).not.toHaveBeenCalled();
    expect(h.storeState.settings).toBe(connected);
    expect(connected.webdav.enabled).toBe(true);
  });
});
