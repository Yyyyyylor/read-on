import { onLibraryDeparture } from './profileLifecycle';
import { FileSyncEngine } from '../../file/engine';
import type { LocalStore } from '../../file/localStore';
import { FileSyncError } from '../../file/provider';
import { withTransferLog } from '../../file/transferLog';
import { createSFTPProvider, openNativeSFTP, type NativeLibraryApproval } from './SFTPProvider';

export async function inspectApprovedLibrary(
  authorize: (signal: AbortSignal) => Promise<NativeLibraryApproval | null>,
  store: LocalStore,
  signal: AbortSignal,
) {
  const denied = (): never => {
    throw new FileSyncError('SFTP approval unavailable', 'AUTH_FAILED');
  };
  if (signal.aborted) return denied();
  const grant = await authorize(signal);
  if (!grant) return denied();
  let closing: Promise<void> | undefined;
  const close = () => (closing ??= Promise.resolve().then(() => grant.close()));
  const cancel = () => {
    void close().catch(() => {});
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) return denied();
    const session = await openNativeSFTP(grant, signal);
    if (!session || signal.aborted) return denied();
    const provider = createSFTPProvider(session);
    const engine = new FileSyncEngine(withTransferLog(provider, 'sftp'), store);
    const index = await engine.pullLibraryIndex();
    if (signal.aborted || !index) return denied();
    return index;
  } finally {
    signal.removeEventListener('abort', cancel);
    await close();
  }
}

// Controlled builds supply the listener. No registration in the normal UI.
// The event only correlates a single native decision to this WebView.
export async function listenForNativeApproval(
  store: LocalStore,
  report: (books: number | null) => void,
) {
  const { listen } = await import('@tauri-apps/api/event');
  const { invoke } = await import('@tauri-apps/api/core');
  let active: AbortController | undefined;
  let disposed = false;
  const unlisten = await listen<string>('sftp-library-approved', async ({ payload: tag }) => {
    if (
      disposed ||
      !/^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i.test(tag)
    )
      return;
    active?.abort();
    const next = new AbortController();
    active = next;
    try {
      const index = await inspectApprovedLibrary(
        async () => ({
          readLibrary: () =>
            invoke<{ body: string; revision: string }>('sftp_read_approved', { tag }),
          close: () => invoke<void>('sftp_close_approved', { tag }),
        }),
        store,
        next.signal,
      );
      if (!next.signal.aborted) report(index.books.length);
    } catch {
      if (!next.signal.aborted) report(null);
    } finally {
      if (active === next) active = undefined;
    }
  });
  const retire = onLibraryDeparture(async () => {
    active?.abort();
    await invoke<void>('sftp_invalidate_profile');
  });
  return () => {
    disposed = true;
    retire();
    active?.abort();
    unlisten();
  };
}
