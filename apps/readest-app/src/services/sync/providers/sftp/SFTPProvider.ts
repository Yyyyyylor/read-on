import {
  FileSyncError,
  type FileSyncProvider,
  type FileEntry,
  type FileHead,
} from '../../file/provider';
import { buildBasePath, buildLibraryPath } from '../../file/layout';

// A session must be scoped to one local library and remote root by native code.
// No login, host keys, signing handles or raw SSH operations are exposed here.
export interface VerifiedSession {
  readRevision(path: string): Promise<{ body: string; revision: string } | null>;
  // Publish a single successor of parent. Never implement as stat + replace.
  commit(path: string, body: string, parent: string | null): Promise<void>;
  stat(path: string): Promise<FileHead | null>;
  list(path: string): Promise<FileEntry[]>;
  mkdir(path: string): Promise<void>;
  readBytes(path: string): Promise<ArrayBuffer | null>;
  putBytes(path: string, bytes: ArrayBuffer): Promise<void>;
  // Native code must constrain local paths to the current library, verify
  // byte counts and publish downloads only after validating a staged file.
  upload(path: string, local: string): Promise<void>;
  download(path: string, local: string): Promise<void>;
  publishImmutable(staged: string, path: string, size: number): Promise<void>;
}

const blocked = (): never => {
  throw new FileSyncError('SFTP operation unavailable', 'CONFLICT');
};
const remote = (path: string) => {
  const base = buildBasePath('/');
  if (
    (path !== base && !path.startsWith(base + '/')) ||
    /[\\\u0000-\u001f]/.test(path) ||
    path
      .slice(1)
      .split('/')
      .some((p) => !p || p === '.' || p === '..')
  )
    blocked();
  return path;
};
const revision = (id: string) => (/^[a-f0-9]{64}$/.test(id) ? id : blocked());

// Only normalized errors may reach transfer history. Backend exceptions can
// contain system paths and endpoint details.
async function perform<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (e) {
    const code = e instanceof FileSyncError ? e.code : 'NETWORK';
    throw new FileSyncError('SFTP transfer failed', code);
  }
}

export function createSFTPProvider(session: VerifiedSession): FileSyncProvider {
  const snapshot = async (path: string) => {
    const result = await perform(() => session.readRevision(remote(path)));
    if (result === null) return null;
    if (typeof result.body !== 'string') blocked();
    // The engine's etag slot carries an opaque revision, never an HTTP ETag.
    return { text: result.body, etag: revision(result.revision) };
  };
  return {
    rootPath: '/',
    readVersionedText: snapshot,
    readText: async (path) => (await snapshot(path))?.text ?? null,
    writeConditionalText: (path, body, parent) =>
      perform(() => session.commit(remote(path), body, parent === null ? null : revision(parent))),
    writeText: async () => blocked(),
    deleteDir: async () => blocked(),
    list: async (path) => {
      // The engine selects the first non-cover, non-config file. Never
      // expose abandoned uploads or internal chain links as readable books.
      const entries = await perform(() => session.list(remote(path)));
      return entries.filter((entry) => {
        if (entry.path !== path + '/' + entry.name || entry.name.includes('/')) blocked();
        remote(entry.path);
        return !entry.name.endsWith('.part') && !entry.name.endsWith('.next');
      });
    },
    head: (path) => perform(() => session.stat(remote(path))),
    ensureDir: async (paths) => {
      for (const path of paths) await perform(() => session.mkdir(remote(path)));
    },
    readBinary: (path) => perform(() => session.readBytes(remote(path))),
    writeBinary: (path, bytes) => perform(() => session.putBytes(remote(path), bytes)),
    uploadStream: async (path, local) => {
      await perform(() => session.upload(remote(path), local));
      return true;
    },
    downloadStream: async (path, local) => {
      await perform(() => session.download(remote(path), local));
      return true;
    },
    publishBookFile: async (path, size, upload) => {
      if (!Number.isSafeInteger(size) || size < 0) blocked();
      const staged = remote(path) + '.' + crypto.randomUUID() + '.part';
      await upload(staged);
      const stat = await perform(() => session.stat(staged));
      if (stat?.size !== size) blocked();
      await perform(() => session.publishImmutable(staged, path, size));
    },
  };
}

// Controlled read-only entry, deliberately absent from automatic provider
// discovery. The native owner selects the profile. JS may neither choose a
// host or path nor request signatures. close() must also cancel pending IO.
export interface NativeLibraryApproval {
  readLibrary(): Promise<{ body: string; revision: string }>;
  close(): Promise<void>;
}

// The registry calls without a grant and stays disabled. A scoped native
// approval only permits inspecting its checkpoint, never general file IO.
export async function openNativeSFTP(
  grant?: NativeLibraryApproval,
  signal?: AbortSignal,
): Promise<VerifiedSession | null> {
  if (!grant || !signal || signal.aborted) return null;
  const denied = (): never => {
    throw new FileSyncError('SFTP approval unavailable', 'AUTH_FAILED');
  };
  return {
    async readRevision(path) {
      if (signal.aborted || path !== buildLibraryPath('/')) return denied();
      try {
        const index = await grant.readLibrary();
        if (signal.aborted || !index) return denied();
        return index;
      } catch (error) {
        if (signal.aborted) return denied();
        throw error;
      }
    },
    commit: denied,
    stat: denied,
    list: denied,
    mkdir: denied,
    readBytes: denied,
    putBytes: denied,
    upload: denied,
    download: denied,
    publishImmutable: denied,
  };
}
