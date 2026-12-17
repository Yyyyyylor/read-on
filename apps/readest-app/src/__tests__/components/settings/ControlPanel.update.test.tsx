// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act } from '@testing-library/react';
import type { ReactNode } from 'react';

const { mockInvoke, mockSaveSysSettings, mockAppService } = vi.hoisted(() => ({
  mockInvoke: vi.fn(async () => false),
  mockSaveSysSettings: vi.fn(),
  mockAppService: {
    hasUpdater: true,
    isWindowsApp: false,
    isAndroidApp: false,
    isMobileApp: false,
    isMobile: false,
    hasOrientationLock: false,
    hasScreenBrightness: false,
    supportsViewTransitionGroup: false,
  },
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: mockInvoke,
}));

vi.mock('@/context/EnvContext', () => ({
  useEnv: () => ({ envConfig: {}, appService: mockAppService }),
}));

vi.mock('@/store/readerStore', () => ({
  useReaderStore: () => ({
    getView: () => null,
    getViews: () => [],
    getViewSettings: () => null,
    recreateViewer: vi.fn(),
  }),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));

vi.mock('@/store/bookDataStore', () => ({
  useBookDataStore: () => ({ getBookData: () => null }),
}));

vi.mock('@/store/settingsStore', () => ({
  useSettingsStore: () => ({
    settings: {
      alwaysShowStatusBar: false,
      autoScreenBrightness: true,
      swipeBrightnessGesture: true,
      screenWakeLock: false,
      autohideCursor: true,
      gamepadEnabled: true,
      reverseWheelPaging: false,
      hideBookshelfPageButtons: true,
      autoCheckUpdates: true,
      updateChannel: 'stable',
      telemetryEnabled: false,
      globalViewSettings: {
        scrolled: false,
        noContinuousScroll: false,
        scrollingOverlap: 0,
        hideScrollbar: false,
        showPaginationButtons: false,
        stablePageNumbers: true,
        disableClick: false,
        disableSwipe: false,
        disablePullDownToBookmark: false,
        fullscreenClickArea: false,
        swapClickArea: false,
        disableDoubleClick: false,
        enableAnnotationQuickActions: true,
        annotationQuickAction: null,
        keepSelectionAfterLookup: false,
        copyToNotebook: false,
        copyWithCitation: false,
        animated: false,
        pageTurnStyle: 'push',
        isEink: false,
        isColorEink: false,
        einkAutoRefreshInterval: 0,
        screenOrientation: 'auto',
        allowScript: false,
      },
    },
  }),
}));

vi.mock('@/hooks/useResetSettings', () => ({
  useResetViewSettings: () => vi.fn(),
}));

vi.mock('@/hooks/useEinkMode', () => ({
  useEinkMode: () => ({ applyEinkMode: vi.fn() }),
}));

vi.mock('@/utils/style', () => ({
  getStyles: vi.fn(),
}));

vi.mock('@/utils/config', () => ({
  getMaxInlineSize: () => 720,
}));

vi.mock('@/utils/bridge', () => ({
  lockScreenOrientation: vi.fn(),
}));

vi.mock('@/helpers/settings', () => ({
  saveSysSettings: (...args: unknown[]) => mockSaveSysSettings(...args),
  saveViewSettings: vi.fn(async () => {}),
}));

vi.mock('@/app/reader/components/annotator/AnnotationTools', () => ({
  getOfferedQuickActions: () => [],
}));

vi.mock('@/app/reader/hooks/useCapturedTurn', () => ({
  applyPageTurnAttributes: vi.fn(),
}));

vi.mock('@/app/reader/utils/iframeEventHandlers', () => ({
  resolveImageViewerGesture: () => 'tap',
}));

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => true,
}));

vi.mock('@/services/constants', () => ({
  DEFAULT_SYSTEM_SETTINGS: { autoCheckUpdates: true, updateChannel: 'stable' },
}));

vi.mock('@/components/settings/primitives', () => ({
  BoxedList: ({
    title,
    children,
    'data-setting-id': settingId,
  }: {
    title?: string;
    children: ReactNode;
    'data-setting-id'?: string;
  }) => (
    <section data-setting-id={settingId}>
      {title && <h3>{title}</h3>}
      {children}
    </section>
  ),
  NavigationRow: ({ title }: { title: string }) => <div>{title}</div>,
  SettingsRow: ({ label, children }: { label: ReactNode; children: ReactNode }) => (
    <div>
      <span>{label}</span>
      {children}
    </div>
  ),
  SettingsSelect: () => null,
  SettingsSwitchRow: ({ label }: { label: ReactNode }) => <div>{label}</div>,
}));

vi.mock('@/components/settings/NumberInput', () => ({ default: () => null }));
vi.mock('@/components/settings/PageTurnerSettings', () => ({ default: () => null }));
vi.mock('@/components/settings/AnnotationToolbarCustomizer', () => ({ default: () => null }));
vi.mock('@/components/settings/KeyboardShortcutsSettings', () => ({ default: () => null }));

vi.mock('@/utils/annotationToolbar', () => ({
  DEFAULT_ANNOTATION_TOOLBAR_ITEMS: [],
}));

vi.mock('@/utils/share', () => ({
  canShareText: () => false,
}));

vi.mock('@/hooks/useEinkRefreshSupported', () => ({
  useEinkRefreshSupported: () => false,
}));

vi.mock('@/utils/telemetry', () => ({
  optInTelemetry: vi.fn(),
  optOutTelemetry: vi.fn(),
}));

import ControlPanel from '@/components/settings/ControlPanel';

describe('ControlPanel update settings entry', () => {
  beforeEach(() => {
    mockInvoke.mockReset();
    mockInvoke.mockResolvedValue(false);
    mockSaveSysSettings.mockReset();
    Object.assign(mockAppService, {
      hasUpdater: true,
      isWindowsApp: false,
      isAndroidApp: false,
      isMobileApp: false,
      isMobile: false,
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('hides Update settings and skips updater reset on Windows native', async () => {
    mockAppService.isWindowsApp = true;
    mockAppService.hasUpdater = false;
    let resetFn: (() => void) | undefined;

    render(
      <ControlPanel
        bookKey=''
        onRegisterReset={(fn) => {
          resetFn = fn;
        }}
      />,
    );
    await act(async () => {});

    expect(screen.queryByText('Update')).toBeNull();
    expect(screen.queryByText('Check Updates on Start')).toBeNull();
    expect(screen.queryByText('Nightly Builds')).toBeNull();

    act(() => {
      resetFn?.();
    });
    expect(mockSaveSysSettings).not.toHaveBeenCalledWith(
      expect.anything(),
      'autoCheckUpdates',
      expect.anything(),
    );
    expect(mockSaveSysSettings).not.toHaveBeenCalledWith(
      expect.anything(),
      'updateChannel',
      expect.anything(),
    );
  });

  it('hides Update settings on Android native even if hasUpdater were true', () => {
    mockAppService.isAndroidApp = true;
    mockAppService.isMobileApp = true;
    mockAppService.hasUpdater = true;
    let resetFn: (() => void) | undefined;

    render(
      <ControlPanel
        bookKey=''
        onRegisterReset={(fn) => {
          resetFn = fn;
        }}
      />,
    );

    expect(screen.queryByText('Update')).toBeNull();
    expect(screen.queryByText('Check Updates on Start')).toBeNull();
    expect(screen.queryByText('Nightly Builds')).toBeNull();

    act(() => {
      resetFn?.();
    });
    expect(mockSaveSysSettings).not.toHaveBeenCalledWith(
      expect.anything(),
      'autoCheckUpdates',
      expect.anything(),
    );
    expect(mockSaveSysSettings).not.toHaveBeenCalledWith(
      expect.anything(),
      'updateChannel',
      expect.anything(),
    );
  });

  it('keeps Update settings on other platforms with updater enabled', () => {
    let resetFn: (() => void) | undefined;

    render(
      <ControlPanel
        bookKey=''
        onRegisterReset={(fn) => {
          resetFn = fn;
        }}
      />,
    );

    expect(screen.getByText('Update')).toBeTruthy();
    expect(screen.getByText('Check Updates on Start')).toBeTruthy();
    expect(screen.getByText('Nightly Builds')).toBeTruthy();

    act(() => {
      resetFn?.();
    });
    expect(mockSaveSysSettings).toHaveBeenCalledWith(expect.anything(), 'autoCheckUpdates', true);
    expect(mockSaveSysSettings).toHaveBeenCalledWith(expect.anything(), 'updateChannel', 'stable');
  });
});
