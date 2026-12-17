import { SyncClient } from '@/libs/sync';
import { replicaSyncClient } from '@/libs/replicaSyncClient';
import { expect, test, vi } from 'vitest';
import type { SystemSettings } from '@/types/settings';
import {
  getCloudSyncProviders,
  getActiveFileSyncBackends,
  isReadestCloudEnabled,
  isReadestCloudStorageActive,
  resolveCloudSyncGate,
} from '@/services/sync/cloudSyncProvider';
import { getAccessToken, getUserID, getSignedInToken } from '@/utils/access';
import { fetchWithAuth } from '@/utils/fetch';
const legacy = {
  // Experimental SFTP must never start even from a foreign settings import.
  sftp: { enabled: true },
  readestCloud: { enabled: true },
  googleDrive: { enabled: true },
  onedrive: { enabled: true },
  icloud: { enabled: true },
  s3: { enabled: true },
} as unknown as SystemSettings;
test.each([undefined, legacy])('never defaults to an upstream provider', (settings) => {
  expect(isReadestCloudEnabled(settings)).toBe(false);
  expect(isReadestCloudStorageActive(settings, 'pro')).toBe(false);
  expect(getCloudSyncProviders(settings)).toEqual([]);
});
test('old imported flags cannot compete with WebDAV, including without a plan', () => {
  const settings = { ...legacy, webdav: { enabled: true } } as SystemSettings;
  expect(getActiveFileSyncBackends(settings, 'free')).toEqual(['webdav']);
  expect(resolveCloudSyncGate(settings, 'free')).toEqual({
    backends: ['webdav'],
    readest: false,
    paused: false,
  });
});
test('cloud request stops before transport', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  try {
    expect(await getAccessToken()).toBeNull();
    expect(getSignedInToken()).toBeNull();
    expect(await getUserID()).toBeNull();
    await expect(fetchWithAuth('https://example.invalid/storage/list', {})).rejects.toThrow(
      'Not authenticated',
    );
    await expect(replicaSyncClient.pull('dictionary', null)).rejects.toThrow('Not authenticated');
    await expect(replicaSyncClient.listReplicaKeys()).rejects.toThrow('Not authenticated');
    const sync = new SyncClient();
    await expect(sync.pullChanges(0, 'notes')).rejects.toThrow('Not authenticated');
    await expect(sync.pushChanges({ books: [] })).rejects.toThrow('Not authenticated');
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});
