// Legacy kinds are accepted as input for restored settings but never instantiated.
import { createSFTPProvider, openNativeSFTP } from '../providers/sftp/SFTPProvider';
import type { FileSyncProvider } from './provider';
import { withTransferLog } from './transferLog';
import { buildBasePath, SYNC_LIBRARY_FILE } from './layout';
import type { S3Settings, WebDAVSettings } from '@/types/settings';
import { isSupportedFileSyncBackend } from '@/services/sync/cloudSyncProvider';
import { createWebDAVProvider } from '@/services/sync/providers/webdav/WebDAVProvider';
import { checkConnection as checkWebDAVConnection } from '@/services/sync/providers/webdav/client';

export type FileSyncBackendKind = 'sftp' | 'webdav' | 'gdrive' | 's3' | 'onedrive' | 'icloud';

/** Minimal settings the registry reads to pick + build backends. */
export interface FileSyncBackendsSettings {
  webdav?: WebDAVSettings;
  sftp?: { enabled: boolean };
  googleDrive?: { enabled?: boolean };
  s3?: S3Settings;
  onedrive?: { enabled?: boolean };
  icloud?: { enabled?: boolean };
}

/**
 * One provider is memoised PER BACKEND and shared by every surface (the reader's
 * per-book sync, the library auto-sync, Sync now / pull to refresh). What makes
 * reuse worth it is the provider's path->id cache (Drive): a cold provider
 * re-resolves /Readest, books/ and library.json by name query on every engine
 * build, so one engine per book open/close/sync turned each user action into a
 * burst of redundant remote requests.
 *
 * The cache is keyed by backend kind because several backends now sync in the
 * same pass (#5062) — a single shared slot would have them evict each other on
 * every alternation. The value's `key` mirrors the connection-relevant settings,
 * so a config edit rebuilds that backend only; stale cached ids self-heal through
 * the provider's 404 eviction. Drive / OneDrive connect and disconnect must call
 * {@link resetFileSyncProviderCache} — their token source changes identity
 * without any key input changing.
 */
const providerCache = new Map<
  FileSyncBackendKind,
  { key: string; provider: FileSyncProvider; logged: FileSyncProvider }
>();

const providerCacheKey = (
  kind: FileSyncBackendKind,
  settings: FileSyncBackendsSettings,
): string => {
  if (kind === 'webdav') {
    const w = settings.webdav;
    return `webdav:${w?.enabled}:${w?.serverUrl}:${w?.username}:${w?.password}:${w?.rootPath}`;
  }
  return kind;
};

export const resetFileSyncProviderCache = (): void => {
  providerCache.clear();
};

/**
 * Build the provider for one backend, or `null` when it cannot run here (WebDAV
 * without config, Drive without a baked client id / secure storage). Async
 * because Drive probes the keychain to assemble its token store.
 */
export const createFileSyncProvider = async (
  kind: FileSyncBackendKind,
  settings: FileSyncBackendsSettings,
  parentTransferId?: string,
): Promise<FileSyncProvider | null> => {
  const cached = await getFileSyncProvider(kind, settings);
  if (!cached) return null;
  return parentTransferId
    ? withTransferLog(cached.provider, kind, parentTransferId)
    : cached.logged;
};

/**
 * Read-only reachability probe. HEAD resolves null for a missing library index,
 * which still proves the backend answered with a valid login; it throws otherwise.
 */
export const checkFileSyncBackend = async (
  kind: FileSyncBackendKind,
  settings: FileSyncBackendsSettings,
): Promise<boolean> => {
  const cached = await getFileSyncProvider(kind, settings);
  if (!cached) return false;
  const { provider } = cached;
  const index = await provider.head(`${buildBasePath(provider.rootPath)}/${SYNC_LIBRARY_FILE}`);
  // WebDAV answers 404 for a missing index and a missing root alike.
  if (!index && kind === 'webdav' && settings.webdav) {
    const { serverUrl, username, password, rootPath } = settings.webdav;
    const root = await checkWebDAVConnection({ serverUrl, username, password }, rootPath);
    if (root.code === 'ROOT_NOT_FOUND') throw new Error('Root directory not found');
  }
  return true;
};

const getFileSyncProvider = async (
  kind: FileSyncBackendKind,
  settings: FileSyncBackendsSettings,
): Promise<{ key: string; provider: FileSyncProvider; logged: FileSyncProvider } | null> => {
  if (!isSupportedFileSyncBackend(kind)) return null;
  // Native must check the active library, pins and key revocation on each
  // session. Never reuse one through the global WebDAV provider cache.
  if (kind === 'sftp') {
    if (!settings.sftp?.enabled || settings.webdav?.enabled) return null;
    const session = await openNativeSFTP();
    if (!session) return null;
    const provider = createSFTPProvider(session);
    return { key: kind, provider, logged: withTransferLog(provider, kind) };
  }
  const key = providerCacheKey(kind, settings);
  const cached = providerCache.get(kind);
  if (cached?.key === key) return cached;
  const provider =
    kind === 'webdav' && settings.webdav ? createWebDAVProvider(settings.webdav) : null;
  if (!provider) return null;
  const entry = { key, provider, logged: withTransferLog(provider, kind) };
  providerCache.set(kind, entry);
  return entry;
};
