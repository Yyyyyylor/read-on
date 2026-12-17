// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from 'vitest';

const webdavClient = vi.hoisted(() => ({ checkConnection: vi.fn(), headFile: vi.fn() }));
vi.mock('@/services/sync/providers/webdav/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/services/sync/providers/webdav/client')>()),
  ...webdavClient,
}));

import {
  checkFileSyncBackend,
  createFileSyncProvider,
  resetFileSyncProviderCache,
} from '@/services/sync/file/providerRegistry';
import type { S3Settings, WebDAVSettings } from '@/types/settings';

const webdav: WebDAVSettings = {
  enabled: true,
  serverUrl: 'https://dav.example.com',
  username: 'u',
  password: 'p',
  rootPath: '/',
};

const s3: S3Settings = {
  enabled: true,
  endpoint: 'https://acc.r2.cloudflarestorage.com',
  region: 'auto',
  bucket: 'readest',
  accessKeyId: 'AKID',
  secretAccessKey: 'SECRET',
};

afterEach(() => {
  vi.clearAllMocks();
  resetFileSyncProviderCache();
});

describe('checkFileSyncBackend', () => {
  const webdav = {
    enabled: true,
    serverUrl: 'http://dav',
    username: 'u',
    password: 'p',
    rootPath: '/books',
  } as WebDAVSettings;

  test('fails when the WebDAV root is gone, which looks like a missing index', async () => {
    webdavClient.headFile.mockResolvedValue(null);
    webdavClient.checkConnection.mockResolvedValue({
      success: false,
      status: 404,
      code: 'ROOT_NOT_FOUND',
    });

    await expect(checkFileSyncBackend('webdav', { webdav })).rejects.toThrow(
      'Root directory not found',
    );
  });

  test('passes a WebDAV root with no library index yet', async () => {
    webdavClient.headFile.mockResolvedValue(null);
    webdavClient.checkConnection.mockResolvedValue({ success: true, status: 207 });

    await expect(checkFileSyncBackend('webdav', { webdav })).resolves.toBe(true);
  });
});

describe('createFileSyncProvider', () => {
  test('builds a WebDAV provider from its settings', async () => {
    const provider = await createFileSyncProvider('webdav', { webdav });
    expect(provider?.rootPath).toBe('/');
  });

  test('returns null for webdav without settings', async () => {
    expect(await createFileSyncProvider('webdav', {})).toBeNull();
  });

  test('returns the same instance for an unchanged connection', async () => {
    const first = await createFileSyncProvider('webdav', { webdav });
    const second = await createFileSyncProvider('webdav', { webdav });
    expect(second).toBe(first);
  });

  test('rebuilds when the connection settings change', async () => {
    const first = await createFileSyncProvider('webdav', { webdav });
    const second = await createFileSyncProvider('webdav', {
      webdav: { ...webdav, password: 'changed' },
    });
    expect(second).not.toBe(first);
  });

  test('resetFileSyncProviderCache forces a rebuild', async () => {
    const first = await createFileSyncProvider('webdav', { webdav });
    resetFileSyncProviderCache();
    const second = await createFileSyncProvider('webdav', { webdav });
    expect(second).not.toBe(first);
  });
});

test.each([
  's3',
  'onedrive',
  'gdrive',
  'icloud',
] as const)('rejects obsolete %s settings', async (kind) => {
  expect(await createFileSyncProvider(kind, { s3, webdav })).toBeNull();
  expect(await checkFileSyncBackend(kind, { s3, webdav })).toBe(false);
});
