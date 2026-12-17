import type { SystemSettings } from '@/types/settings';
import type { UserPlan } from '@/types/quota';
import type { FileSyncBackendKind } from '@/services/sync/file/providerRegistry';

// Retain legacy provider names so imported settings can be read. Only the
// explicit file-backend allowlist below can activate a transport.
export type CloudSyncProviderKind = 'readest' | FileSyncBackendKind;

/** Settings slice key for a third-party backend kind. */
export const settingsKeyForBackend = (
  kind: FileSyncBackendKind,
): 'sftp' | 'webdav' | 'googleDrive' | 's3' | 'onedrive' | 'icloud' =>
  kind === 'gdrive' ? 'googleDrive' : kind;

/** Providers whose saved connection the Integrations page can Forget (#7799). */
export type ForgettableConnection = 'webdav' | 's3';

/**
 * Reset a provider's server address and login to the defaults. Per-device
 * state (`enabled`, `deviceId`, sync toggles, cursors) is kept: Forget only
 * removes what the user typed into the connect form.
 */
export const withConnectionForgotten = (
  settings: SystemSettings,
  kind: ForgettableConnection,
): SystemSettings =>
  kind === 'webdav'
    ? {
        ...settings,
        webdav: { ...settings.webdav, serverUrl: '', username: '', password: '', rootPath: '/' },
      }
    : {
        ...settings,
        s3: {
          ...settings.s3,
          endpoint: '',
          region: 'auto',
          bucket: '',
          accessKeyId: '',
          secretAccessKey: '',
        },
      };

/** Human-readable provider name (product names — deliberately untranslated). */
export const cloudProviderDisplayName = (kind: CloudSyncProviderKind): string =>
  kind === 'sftp'
    ? 'SFTP'
    : kind === 'gdrive'
      ? 'Google Drive'
      : kind === 'webdav'
        ? 'WebDAV'
        : kind === 's3'
          ? 'S3'
          : kind === 'onedrive'
            ? 'OneDrive'
            : kind === 'icloud'
              ? 'iCloud'
              : 'Readest Cloud';

/**
 * SFTP is registered but cannot run until native and server qualification.
 */
export const SUPPORTED_FILE_SYNC_BACKENDS: readonly FileSyncBackendKind[] = ['webdav'];

export const isSupportedFileSyncBackend = (kind: FileSyncBackendKind): boolean =>
  SUPPORTED_FILE_SYNC_BACKENDS.includes(kind);

/**
 * The third-party backends the user has switched on, in a STABLE order that
 * every loop, list, and sync pass in the app relies on.
 *
 * Only backends in {@link SUPPORTED_FILE_SYNC_BACKENDS} are returned; legacy
 * `enabled` flags for other providers are ignored.
 */
export const getEnabledFileSyncBackends = (
  settings: SystemSettings | null | undefined,
): FileSyncBackendKind[] => {
  const enabled: FileSyncBackendKind[] = [];
  if (settings?.webdav?.enabled && isSupportedFileSyncBackend('webdav')) {
    enabled.push('webdav');
  } else if (settings?.sftp?.enabled && isSupportedFileSyncBackend('sftp')) {
    enabled.push('sftp');
  }
  return enabled;
};

/** Any third-party file-sync backend switched on. */
export const hasAnyThirdPartyEnabled = (settings: SystemSettings | null | undefined): boolean =>
  getEnabledFileSyncBackends(settings).length > 0;

/**
 * Whether Readest Cloud syncs on this device.
 *
 * Readest Cloud background sync is unconditionally disabled regardless of any
 * persisted `readestCloud.enabled` or third-party backend flags.
 */
export const isReadestCloudEnabled = (_settings?: SystemSettings | null | undefined): boolean =>
  false;

/** Every provider syncing the library on this device, Readest Cloud first. */
export const getCloudSyncProviders = (
  settings: SystemSettings | null | undefined,
): CloudSyncProviderKind[] => [
  ...(isReadestCloudEnabled(settings) ? (['readest'] as const) : []),
  ...getEnabledFileSyncBackends(settings),
];

/** Comma-joined product names, for the "Synced via {{provider}}" copy. */
export const cloudProvidersDisplayName = (kinds: CloudSyncProviderKind[]): string =>
  kinds.map(cloudProviderDisplayName).join(', ');

/**
 * `isCloudSyncAllowed` needs the UserPlan, which comes from the async
 * auth JWT — non-React modules (transferManager, syncCategories) cannot
 * resolve it synchronously. The plan-resolution flow (auth / quota
 * refresh) writes the latest plan here; gate checks read it back.
 * Defaults to 'free', the most restrictive plan, so a gate evaluated
 * before the first auth resolution can only be too cautious, never too
 * permissive.
 */
let cachedUserPlan: UserPlan = 'free';

export const setCachedUserPlan = (plan: UserPlan | undefined): void => {
  cachedUserPlan = plan ?? 'free';
};

export const getCachedUserPlan = (): UserPlan => cachedUserPlan;

/**
 * Cached alongside the plan for the same reason: premium access is now the
 * plan OR an outright Full Customization purchase, and a storage-only buyer
 * reports the `purchase` plan without being entitled. Defaults to false, the
 * restrictive side.
 */
let cachedCustomizationPurchased = false;

export const setCachedCustomizationPurchased = (purchased: boolean | undefined): void => {
  cachedCustomizationPurchased = purchased ?? false;
};

export const getCachedCustomizationPurchased = (): boolean => cachedCustomizationPurchased;

export interface CloudSyncGate {
  /** Readest Cloud syncs the library channels (rows, progress, notes, files). */
  readest: boolean;
  /** Third-party backends the user switched on, in the fixed webdav/gdrive/s3/onedrive/icloud order. */
  backends: FileSyncBackendKind[];
  /**
   * True when third-party backends are switched on but the plan does not allow
   * cloud sync. Paused means paused: a paused backend does not sync. Readest
   * Cloud is unaffected — if it is on it keeps running, because the user asked
   * for it, not as a silent fallback (#4959).
   */
  paused: boolean;
}

// The native fork connects directly to the user's own server. Keep this
// separate from the global self-hosting flag and other provider entitlements.
export const isStandaloneWebDAV = () => process.env['NEXT_PUBLIC_READ_ON_WEBDAV'] === 'true';

export const resolveCloudSyncGate = (
  settings: SystemSettings | null | undefined,
  _plan: UserPlan = cachedUserPlan,
  _customizationPurchased: boolean = cachedCustomizationPurchased,
): CloudSyncGate => {
  const backends = getEnabledFileSyncBackends(settings);
  return { readest: false, backends, paused: false };
};

/** The backends that may actually run right now (empty when paused). */
export const getActiveFileSyncBackends = (
  settings: SystemSettings | null | undefined,
  plan?: UserPlan,
): FileSyncBackendKind[] => {
  const gate = resolveCloudSyncGate(settings, plan);
  return gate.paused ? [] : gate.backends;
};

/**
 * One-time upgrade migration helper (appService migrate20260706): users
 * who already had WebDAV/Drive enabled before provider selection shipped
 * become "third-party selected" on upgrade, which gates native Readest
 * Cloud uploads off — with syncBooks at its old `false` default their
 * books would back up nowhere. Flip syncBooks on for every enabled backend.
 * Mutates `settings` in place (the migration runner saves the same
 * snapshot afterwards) and returns whether anything changed.
 */
export const applySyncBooksAutoEnable = (settings: SystemSettings): boolean => {
  let changed = false;
  for (const kind of getEnabledFileSyncBackends(settings)) {
    // A switch (rather than a generically-keyed write) keeps each branch's
    // settings slice type intact; `settings[key] = { ...slice, syncBooks }`
    // does not typecheck when `key` is a union of literal keys.
    switch (kind) {
      case 'webdav':
        if (settings.webdav && !settings.webdav.syncBooks) {
          settings.webdav = { ...settings.webdav, syncBooks: true };
          changed = true;
        }
        break;
      case 'gdrive':
        if (settings.googleDrive && !settings.googleDrive.syncBooks) {
          settings.googleDrive = { ...settings.googleDrive, syncBooks: true };
          changed = true;
        }
        break;
      case 's3':
        if (settings.s3 && !settings.s3.syncBooks) {
          settings.s3 = { ...settings.s3, syncBooks: true };
          changed = true;
        }
        break;
      case 'onedrive':
        if (settings.onedrive && !settings.onedrive.syncBooks) {
          settings.onedrive = { ...settings.onedrive, syncBooks: true };
          changed = true;
        }
        break;
      case 'icloud':
        if (settings.icloud && !settings.icloud.syncBooks) {
          settings.icloud = { ...settings.icloud, syncBooks: true };
          changed = true;
        }
        break;
    }
  }
  return changed;
};

/**
 * Whether Readest Cloud storage may be written to (book file uploads and the
 * native book/progress/note rows). Now simply "is Readest Cloud switched on" —
 * it no longer means "and nothing else is". A user can mirror to Drive AND keep
 * Readest Cloud; whether book *files* also go to Readest is still governed
 * separately by the Manage Sync "book" toggle and the transfer queue.
 */
export const isReadestCloudStorageActive = (
  settings: SystemSettings | null | undefined,
  _plan?: UserPlan,
): boolean => isReadestCloudEnabled(settings);
