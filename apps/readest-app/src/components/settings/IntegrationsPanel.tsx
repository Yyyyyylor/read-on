import SFTPTrial from './integrations/SFTPTrial';
import clsx from 'clsx';
import React, { useEffect, useState } from 'react';
import { MdChevronRight } from 'react-icons/md';
import { RiRssLine, RiCloudLine, RiWifiLine, RiAlertLine, RiInformationLine } from 'react-icons/ri';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useSettingsStore } from '@/store/settingsStore';
import { useCustomOPDSStore } from '@/store/customOPDSStore';
import { useFileSyncStore } from '@/store/fileSyncStore';
import { CatalogManager } from '@/app/opds/components/CatalogManager';
import WebDAVForm from './integrations/WebDAVForm';
import { persistCloudProviderEnabled } from './integrations/cloudSync';
import { getThirdPartyRowStatus } from './integrations/cloudSyncStatus';
import SubPageHeader from './SubPageHeader';
import { SelectionAI } from '@/components/SelectionAI';
import { SectionTitle, SettingLabel, Tips } from './primitives';

import { useLocalSendStore } from '@/store/localsendStore';
import { isTauriAppPlatform } from '@/services/environment';
import { eventDispatcher } from '@/utils/event';
import {
  getLocalSendAlias,
  isLocalSendEnabled,
  setLocalSendEnabled,
} from '@/services/localsend/devicePrefs';
import LocalSendForm from './integrations/LocalSendForm';
import {
  getConnectorHealth,
  getConnectorTotals,
  readFlowState,
  subscribeFlowState,
} from '@/services/sync/dataFlow/log';

type SubPage = 'webdav' | 'opds' | 'localsend' | 'data-flow' | null;

/**
 * Integrations panel — single point of discovery for external service config:
 * WebDAV, BookDrop, OPDS and selected-text AI.
 *
 * Pattern: boxed list of rows. Each row pushes the panel into an inline
 * sub-page (with breadcrumb back-navigation matching the Dictionaries
 * pattern) — no nested modals.
 */
const IntegrationsPanel: React.FC = () => {
  const _ = useTranslation();
  const [ai, setAI] = useState(false);
  const { envConfig } = useEnv();
  const { settings, requestedSubPage, setRequestedSubPage } = useSettingsStore();
  const opdsCatalogs = useCustomOPDSStore((s) => s.catalogs);
  const opdsCount = opdsCatalogs.filter((c) => !c.deletedAt).length;
  // Surface a library-wide WebDAV sync that's mid-flight in the row's
  // status line. Keeps the user from feeling like the run was lost
  // when they back out of the WebDAV sub-page or close the dialog.
  const isWebDAVSyncing = useFileSyncStore((s) => s.byKind.webdav?.isSyncing ?? false);
  const webdavLastError = useFileSyncStore((s) => s.lastErrorByKind.webdav);

  // The device name Nearby BookDrop announces once its service is running,
  // so the integrations row can show it in place of a bare "On".
  const localSendAlias = useLocalSendStore((s) => s.status?.alias);
  // Toggled inline here or on the BookDrop sub-page; both announce the change
  // with `localsend-prefs-changed`, which also starts/stops the service.
  const [localSendEnabled, setLocalSendEnabledState] = useState(isLocalSendEnabled);
  useEffect(() => {
    const onPrefsChanged = () => setLocalSendEnabledState(isLocalSendEnabled());
    eventDispatcher.on('localsend-prefs-changed', onPrefsChanged);
    return () => eventDispatcher.off('localsend-prefs-changed', onPrefsChanged);
  }, []);

  const flowState = React.useSyncExternalStore(subscribeFlowState, readFlowState, readFlowState);
  const flowConnectors = [
    { id: 'webdav', title: _('WebDAV') },
    { id: 'opds', title: _('OPDS Catalogs') },
    ...(isTauriAppPlatform() ? [{ id: 'localsend' as const, title: _('Nearby BookDrop') }] : []),
  ] as const;
  const flowProblems = flowConnectors.filter(
    ({ id }) => getConnectorHealth(flowState, id) === 'failed',
  ).length;
  const flowLabel =
    flowProblems > 0
      ? `${_('Data Flow')}: ${_('Needs attention')}: ${flowProblems}`
      : _('Data Flow');

  const [subPage, setSubPage] = useState<SubPage>(null);

  // Hydrate the OPDS store from settings so the row's catalog count is
  // accurate on first open. Without this the store starts empty and the
  // count reads zero until the user drills into the OPDS sub-page (where
  // CatalogManager loads it). Loading happens once per mount; the store
  // handles backfilling contentId for legacy entries.
  useEffect(() => {
    void useCustomOPDSStore.getState().loadCustomOPDSCatalogs(envConfig);
  }, [envConfig]);

  // Deep-link consumption: when a caller (e.g. OPDS browser close handler)
  // sets `requestedSubPage` in the store before opening the dialog, drill
  // straight into that sub-page on mount and clear the request so it doesn't
  // stick to the next open. Recognised values match the SubPage union.
  useEffect(() => {
    if (!requestedSubPage) return;
    if (
      requestedSubPage === 'webdav' ||
      requestedSubPage === 'opds' ||
      (requestedSubPage === 'localsend' && isTauriAppPlatform())
    ) {
      setSubPage(requestedSubPage);
    } else if (requestedSubPage === 'cloudsync') {
      // Back-compat with the brief unified "Cloud Sync" page.
      setSubPage('webdav');
    }
    setRequestedSubPage(null);
  }, [requestedSubPage, setRequestedSubPage]);

  // Sub-page wrapper matches the list-view's `my-4 w-full` so the
  // SubPageHeader's "Integrations" label lands at the exact same Y position
  // as the list-view's h2 — clicking a row reads as a navigation morph
  // rather than a layout shift.
  if (subPage === 'localsend')
    return (
      <div className='my-4 w-full'>
        <LocalSendForm onBack={() => setSubPage(null)} />
      </div>
    );

  if (subPage === 'data-flow')
    return (
      <div className='my-4 w-full space-y-4'>
        <SubPageHeader
          parentLabel={_('Integrations')}
          currentLabel={_('Data Flow')}
          description={_('See where your reading data comes from and where it goes')}
          onBack={() => setSubPage(null)}
        />
        {flowConnectors.map(({ id, title }) => {
          const { pulled, pushed } = getConnectorTotals(flowState, id);
          return (
            <button
              type='button'
              key={id}
              className='card border-base-200 w-full border p-4 text-start'
              onClick={() => setSubPage(id)}
            >
              <span className='font-semibold'>{title}</span>
              <span>
                {_('Received')} {pulled} · {_('Sent')} {pushed}
              </span>
              {getConnectorHealth(flowState, id) === 'failed' && (
                <span className='text-error'>{_('Needs attention')}</span>
              )}
            </button>
          );
        })}
      </div>
    );
  if (subPage === 'webdav')
    return (
      <div className='my-4 w-full'>
        <SubPageHeader
          parentLabel={_('Integrations')}
          currentLabel={_('WebDAV')}
          description={_(
            'Sync your library, reading progress, and highlights with a WebDAV server.',
          )}
          onBack={() => setSubPage(null)}
        />
        <WebDAVForm />
        {settings.webdav?.enabled && (
          <div className='mt-5'>
            <Tips>
              <li>
                {_('{{provider}} keeps a full copy of your books, progress, and annotations.', {
                  provider: _('WebDAV'),
                })}
              </li>
            </Tips>
          </div>
        )}
      </div>
    );
  if (subPage === 'opds')
    return (
      <div className='my-4 w-full'>
        <SubPageHeader
          parentLabel={_('Integrations')}
          currentLabel={_('OPDS Catalogs')}
          description={_('Browse and download books from online catalogs.')}
          onBack={() => setSubPage(null)}
        />
        <CatalogManager inSubPage />
      </div>
    );

  // custom alias, then a bare "On" until the service reports its alias).
  const localSendName = localSendAlias || getLocalSendAlias();
  const localSendStatus = !localSendEnabled
    ? _('Off')
    : localSendName
      ? _('Visible as {{name}}', { name: localSendName })
      : _('On');

  const toggleLocalSend = (next: boolean) => {
    setLocalSendEnabled(next);
    eventDispatcher.dispatch('localsend-prefs-changed', {});
  };

  const webdavConfigured = !!(settings.webdav?.serverUrl && settings.webdav?.username);
  const webdavStatus = getThirdPartyRowStatus(_, {
    enabled: !!settings.webdav?.enabled,
    configured: webdavConfigured,
    syncing: isWebDAVSyncing,
    paused: false,
    lastError: webdavLastError,
    syncBooks: settings.webdav?.syncBooks ?? false,
    booksBackedUpElsewhere: false,
  });

  const toggleWebDAV = async (next: boolean) => {
    await persistCloudProviderEnabled(envConfig, 'webdav', next);
  };

  const opdsStatus =
    opdsCount > 0 ? _('{{count}} catalog', { count: opdsCount }) : _('No catalogs');

  return (
    <div className='my-4 w-full space-y-6'>
      <div className='w-full px-4'>
        <div className='mb-1.5 flex items-center justify-between gap-2'>
          <h2 className='text-lg font-semibold tracking-tight'>{_('Integrations')}</h2>
          <button
            type='button'
            title={flowLabel}
            aria-label={flowLabel}
            onClick={() => setSubPage('data-flow')}
            className='btn btn-ghost touch-target h-8 min-h-8 shrink-0 gap-1 rounded-full px-1.5 font-normal'
          >
            {flowProblems > 0 ? (
              <RiAlertLine aria-hidden='true' className='h-4 w-4' />
            ) : (
              <RiInformationLine aria-hidden='true' className='h-4 w-4' />
            )}
            {flowProblems > 0 && <span className='text-sm tabular-nums'>{flowProblems}</span>}
          </button>
        </div>
      </div>

      {/* Nearby BookDrop is the one integration that is on by default, and it
          listens on the local network, so it leads the panel (#6360). */}
      {isTauriAppPlatform() && (
        <div className='w-full' data-setting-id='settings.integrations.localsend'>
          <SectionTitle className='mb-2'>{_('Local Network')}</SectionTitle>
          <div className='card eink-bordered border-base-200 bg-base-100 overflow-hidden border'>
            <CloudProviderRow
              icon={RiWifiLine}
              title={_('Nearby BookDrop')}
              status={localSendStatus}
              checked={localSendEnabled}
              canToggle
              onToggle={toggleLocalSend}
              onOpen={() => setSubPage('localsend')}
              toggleLabel={_('Enable Nearby BookDrop')}
            />
          </div>
        </div>
      )}
      <div className='w-full' data-setting-id='settings.integrations.selectionAI'>
        <button className='btn' onClick={() => setAI(true)}>
          选文 AI · 配置接口
        </button>
      </div>
      {ai && <SelectionAI onClose={() => setAI(false)} />}
      <div className='w-full' data-setting-id='settings.integrations.cloudSync'>
        <SectionTitle className='mb-2'>{_('Cloud Sync')}</SectionTitle>
        <div className='card eink-bordered border-base-200 bg-base-100 overflow-hidden border'>
          <div
            className='divide-base-200 divide-y'
            role='group'
            aria-label={_('Cloud sync providers')}
          >
            <CloudProviderRow
              icon={RiCloudLine}
              title={_('WebDAV')}
              status={webdavStatus}
              checked={!!settings.webdav?.enabled}
              canToggle={webdavConfigured || !!settings.webdav?.enabled}
              onToggle={toggleWebDAV}
              onOpen={() => setSubPage('webdav')}
              toggleLabel={_('Sync with WebDAV')}
            />
            <div className='flex items-center justify-between gap-4 p-3'>
              <label className='flex-1' htmlFor='sftp-disabled'>
                SFTP
                <span className='block text-sm opacity-70'>
                  {_('Unavailable until native key protection and safe sync are verified.')}
                </span>
              </label>
              <input
                type='checkbox'
                role='switch'
                className='toggle'
                id='sftp-disabled'
                disabled
                checked={false}
              />
            </div>
            {process.env['NEXT_PUBLIC_READ_ON_SFTP_TRIAL'] === '1' && !settings.webdav?.enabled && <SFTPTrial />}
          </div>
        </div>
        {!settings.webdav?.enabled && (
          <div className='mt-5'>
            <Tips>
              <li>
                {_(
                  'Library sync is off. Your books, progress, and annotations stay on this device.',
                )}
              </li>
            </Tips>
          </div>
        )}
      </div>

      <div className='w-full' data-setting-id='settings.integrations.catalogs'>
        <SectionTitle className='mb-2'>{_('Content Sources')}</SectionTitle>
        <div className='card eink-bordered border-base-200 bg-base-100 overflow-hidden border'>
          <div className='divide-base-200 divide-y'>
            <IntegrationRow
              icon={RiRssLine}
              title={_('OPDS Catalogs')}
              status={opdsStatus}
              onClick={() => setSubPage('opds')}
            />
          </div>
        </div>
      </div>
    </div>
  );
};

interface IntegrationRowProps {
  icon: React.ElementType;
  title: string;
  status: string;
  onClick: () => void;
}

const IntegrationRow: React.FC<IntegrationRowProps> = ({ icon: Icon, title, status, onClick }) => {
  return (
    <button
      type='button'
      onClick={onClick}
      className={clsx(
        'group flex w-full items-center gap-3 px-4 py-3 text-start',
        'transition-colors duration-150',
        'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
      )}
    >
      <span
        className={clsx(
          'flex h-9 w-9 shrink-0 items-center justify-center rounded-full',
          'bg-base-200 text-base-content/70',
          'transition-colors duration-150',
          'group-hover:bg-base-300/70',
        )}
      >
        <Icon className='h-5 w-5' />
      </span>
      <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
        <SettingLabel>{title}</SettingLabel>
        <span className='text-base-content/65 truncate text-[0.85em]'>{status}</span>
      </div>
      <MdChevronRight className='text-base-content/50 h-5 w-5 shrink-0 rtl:-scale-x-100' />
    </button>
  );
};

interface CloudProviderRowProps {
  icon: React.ElementType;
  title: string;
  status: string;
  /** This provider syncs the library. */
  checked: boolean;
  /** Can be toggled inline once configured (or to disable an active provider). */
  canToggle: boolean;
  onToggle: (next: boolean) => void;
  onOpen: () => void;
  /** Accessible label for the checkbox (e.g. "Sync with WebDAV"). */
  toggleLabel: string;
}

/**
 * A cloud-sync provider row. Two controls: a trailing checkbox that turns this
 * provider's library sync on or off — enabled only when it's already configured
 * — and the row body / chevron that opens its config sub-page (connect, sync
 * options, disconnect).
 */
const CloudProviderRow: React.FC<CloudProviderRowProps> = ({
  icon: Icon,
  title,
  status,
  checked,
  canToggle,
  onToggle,
  onOpen,
  toggleLabel,
}) => {
  return (
    <div className='group flex w-full items-center gap-3 px-4 py-3'>
      <button
        type='button'
        onClick={onOpen}
        className={clsx(
          'flex min-w-0 flex-1 items-center gap-3 text-start',
          'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset',
        )}
      >
        <span
          className={clsx(
            'flex h-9 w-9 shrink-0 items-center justify-center rounded-full',
            'bg-base-200 text-base-content/70',
            'transition-colors duration-150',
            'group-hover:bg-base-300/70',
          )}
        >
          <Icon className='h-5 w-5' />
        </span>
        <div className='flex min-w-0 flex-1 flex-col gap-0.5'>
          <SettingLabel>{title}</SettingLabel>
          <span className='text-base-content/65 truncate text-[0.85em]'>{status}</span>
        </div>
      </button>
      <input
        type='checkbox'
        className='checkbox checkbox-sm shrink-0'
        checked={checked}
        disabled={!canToggle}
        onChange={(e) => onToggle(e.target.checked)}
        aria-label={toggleLabel}
        title={toggleLabel}
      />
      <button
        type='button'
        onClick={onOpen}
        aria-label={title}
        className={clsx(
          'text-base-content/50 hover:text-base-content/80 shrink-0 rounded-sm',
          'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
        )}
      >
        <MdChevronRight className='h-5 w-5 rtl:-scale-x-100' />
      </button>
    </div>
  );
};

export default IntegrationsPanel;
