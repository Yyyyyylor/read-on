// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SystemSettings } from '@/types/settings';
import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';

const h = vi.hoisted(() => ({
  user: null as { id: string } | null,
  router: { push: vi.fn(), replace: vi.fn() },
  login: vi.fn(),
  opds: vi.fn(async (_verbose?: boolean) => {}),
  abs: vi.fn(async () => {}),
  pull: vi.fn(async (_full?: boolean, _verbose?: boolean) => {}),
  stages: [] as (() => Promise<void>)[],
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: h.user }) }));
vi.mock('@/hooks/useAppRouter', () => ({ useAppRouter: () => h.router }));
vi.mock('@/utils/nav', () => ({ navigateToLogin: (...args: unknown[]) => h.login(...args) }));
vi.mock('@/hooks/useOPDSSubscriptions', () => ({
  useOPDSSubscriptions: () => ({ checkOPDSSubscriptions: h.opds }),
}));
vi.mock('@/hooks/useABSSync', () => ({ useABSSync: () => ({ checkABSServers: h.abs }) }));
vi.mock('@/hooks/usePullToRefresh', () => ({
  usePullToRefresh: (_ref: unknown, ...stages: (() => Promise<void>)[]) => {
    h.stages = stages;
  },
}));

import { useSettingsStore } from '@/store/settingsStore';
import {
  setCachedUserPlan,
  setCachedCustomizationPurchased,
} from '@/services/sync/cloudSyncProvider';

vi.mock('@/services/runtimeConfig', () => ({ getRuntimeConfig: () => ({ selfHosted: false }) }));
import { useLibraryRefresh } from '@/app/library/hooks/useLibraryRefresh';

const defaults = DEFAULT_SYSTEM_SETTINGS as SystemSettings;
beforeEach(() => {
  vi.clearAllMocks();
  h.user = null;
  vi.stubEnv('SELF_HOSTED', 'false');
  vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false');
  setCachedUserPlan('plus');
  setCachedCustomizationPurchased(false);
  useSettingsStore.setState({ settings: { ...defaults, opdsCatalogs: [], absServers: [] } });
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  setCachedUserPlan(undefined);
  setCachedCustomizationPurchased(false);
});

for (const [stage, fullRefresh] of [false, true].entries()) {
  describe(`library refresh stage ${stage + 1}`, () => {
    const refresh = async () => {
      renderHook(() => useLibraryRefresh({ current: null }, h.pull));
      await act(() => h.stages[stage]!());
    };

    it('refreshes OPDS subscriptions without a Readest account', async () => {
      useSettingsStore.getState().settings.opdsCatalogs = [
        { id: 'opds', name: 'Books', url: 'https://books.example/opds', autoDownload: true },
      ];
      await refresh();
      expect(h.login).not.toHaveBeenCalled();
      expect(h.opds).toHaveBeenCalledWith(true);
      expect(h.pull).toHaveBeenCalledWith(fullRefresh, true);
    });

    it.each([
      'webdav',
      'googleDrive',
      's3',
      'onedrive',
      'icloud',
      'kosync',
      'bookorbit',
    ] as const)('does not require a Readest account when %s is enabled', async (provider) => {
      const settings = useSettingsStore.getState().settings;
      useSettingsStore.setState({
        settings: { ...settings, [provider]: { ...settings[provider], enabled: true } },
      });
      await refresh();
      expect(h.login).not.toHaveBeenCalled();
      expect(h.pull).toHaveBeenCalledWith(fullRefresh, true);
    });

    it('stays local without account, ignores old playback servers and still checks OPDS', async () => {
      await refresh();
      expect(h.login).not.toHaveBeenCalled();
      expect(h.pull).toHaveBeenCalledWith(fullRefresh, true);
      expect(h.opds).toHaveBeenCalledWith(true);
      expect(h.abs).not.toHaveBeenCalled();
    });
  });
}
