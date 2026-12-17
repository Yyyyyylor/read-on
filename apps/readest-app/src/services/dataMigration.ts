import { leaveSFTPProfile } from './sync/providers/sftp/profileLifecycle';
import { join } from '@tauri-apps/api/path';
import type { AppService, FileItem } from '@/types/system';
import type { SystemSettings } from '@/types/settings';
import { getDirPath } from '@/utils/path';

type MigrationFS = Pick<
  AppService,
  'createDir' | 'copyFile' | 'readDirectory' | 'setCustomRootDir' | 'resolveFilePath'
>;

const normalize = (path: string) =>
  path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase() + '/';

export async function copyDataAndSwitch(
  fs: MigrationFS,
  source: string,
  target: string,
  files: FileItem[],
  settings: SystemSettings,
  persist: (next: SystemSettings) => Promise<void>,
  progress: (index: number) => void,
) {
  const from = normalize(source);
  const to = normalize(target);
  if (
    from.startsWith(to) ||
    to.startsWith(from) ||
    to.split('/').some((part) => part === '..' || part === '.')
  ) {
    throw new Error('Choose a separate folder outside the existing data directory.');
  }
  await leaveSFTPProfile();
  // Exclusive creation prevents merging with another library or retrying
  // into a partial copy. Never delete the original, even after success.
  await fs.createDir(target, 'None', false);
  for (const [index, file] of files.entries()) {
    if (/^([/\\]|[a-z]:)/i.test(file.path) || file.path.split(/[/\\]/).includes('..'))
      throw new Error('Invalid relative path');
    progress(index);
    await fs.copyFile(await join(source, file.path), 'None', await join(target, file.path), 'None');
  }
  for (const dir of [source, target]) {
    const snapshot = await fs.readDirectory(dir, 'None', undefined, true);
    const sizes = new Map(snapshot.map((file) => [file.path, file.size]));
    if (sizes.size !== files.length || files.some((file) => sizes.get(file.path) !== file.size)) {
      throw new Error('Library changed or copy incomplete.');
    }
  }
  const customRootDir = getDirPath(target);
  try {
    await fs.setCustomRootDir(customRootDir);
    const next = {
      ...settings,
      customRootDir,
      localBooksDir: await fs.resolveFilePath('', 'Books'),
    };
    await persist(next);
    return next;
  } catch (error) {
    await fs.setCustomRootDir(settings.customRootDir ?? '');
    throw error;
  }
}
