// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Imported accounts must not restore upstream sign-in or provider entry points.
const push = vi.fn();
const auth = vi.hoisted(() => ({ user: null as { id: string } | null }));

vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: { isDesktopApp: true, isMacOSApp: true } }),
}));
vi.mock('@/context/AuthContext', () => ({ useAuth: () => ({ user: auth.user }) }));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string, o?: Record<string, unknown>) =>
    s.replace(/\{\{(\w+)\}\}/g, (_m, k) => String(o?.[k] ?? '')),
}));
vi.mock('@/hooks/useQuotaStats', () => ({
  useQuotaStats: () => ({ userProfilePlan: 'free', customizationPurchased: false }),
}));
vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: {},
    requestedSubPage: null,
    setRequestedSubPage: vi.fn(),
  }),
}));
vi.mock('@/services/environment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/environment')>()),
  isTauriAppPlatform: () => true,
  isWebAppPlatform: () => false,
}));
vi.mock('@/app/opds/components/CatalogManager', () => ({ CatalogManager: () => null }));

import IntegrationsPanel from '@/components/settings/IntegrationsPanel';

const premiumRows = ['Google Drive', 'WebDAV', 'S3 Storage', 'OneDrive', 'iCloud'];

afterEach(() => {
  vi.unstubAllEnvs();
  cleanup();
  push.mockClear();
  auth.user = null;
});

describe('IntegrationsPanel offline access', () => {
  for (const signedIn of [false, true]) {
    it.each(
      premiumRows,
    )(`checks %s without login redirects (legacy account ${signedIn})`, (title) => {
      auth.user = signedIn ? { id: 'legacy' } : null;
      render(<IntegrationsPanel />);
      const row = screen.queryByRole('button', { name: title });
      if (title === 'WebDAV') {
        fireEvent.click(row!);
        expect(screen.getByText('Server URL')).toBeDefined();
      } else {
        expect(row).toBeNull();
      }
      expect(push).not.toHaveBeenCalled();
    });
  }
});

it('opens native WebDAV settings while signed out', () => {
  vi.stubEnv('NEXT_PUBLIC_READ_ON_WEBDAV', 'true');
  render(<IntegrationsPanel />);
  fireEvent.click(screen.getByRole('button', { name: 'WebDAV' }));
  expect(push).not.toHaveBeenCalled();
  expect(screen.getByText('Server URL')).toBeDefined();
});

it('keeps the separate SFTP switch unavailable before device qualification', () => {
  render(<IntegrationsPanel />);
  const input = screen.getByRole('switch', { name: /SFTP/ }) as HTMLInputElement;
  expect(input.disabled).toBe(true);
  expect(input.checked).toBe(false);
});
