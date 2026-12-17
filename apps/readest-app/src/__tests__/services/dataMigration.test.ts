import { expect, test, vi } from 'vitest';
import { copyDataAndSwitch } from '@/services/dataMigration';
import type { SystemSettings } from '@/types/settings';
vi.mock('@tauri-apps/api/path', () => ({ join: async (...parts: string[]) => parts.join('/') }));
const files = [{ path: 'Books/h/config.json', size: 22 }];
const settings = { customRootDir: '/old' } as SystemSettings;
function fixture() {
  return {
    createDir: vi.fn(),
    copyFile: vi.fn(),
    readDirectory: vi.fn().mockResolvedValue(files),
    setCustomRootDir: vi.fn(),
    resolveFilePath: vi.fn().mockResolvedValue('/new/ReadOn/Books'),
  };
}
test.each(
  [files, []].map((entries) => ({ entries })),
)('switches verified data including empty libraries $entries', async ({ entries }) => {
  const fs = fixture();
  fs.readDirectory.mockResolvedValue(entries);
  const persist = vi.fn();
  const next = await copyDataAndSwitch(
    fs,
    '/old/ReadOn',
    '/new/ReadOn',
    entries,
    settings,
    persist,
    vi.fn(),
  );
  expect(fs.createDir).toHaveBeenCalledWith('/new/ReadOn', 'None', false);
  expect(fs.copyFile).toHaveBeenCalledTimes(entries.length);
  expect(next).toMatchObject({ customRootDir: '/new', localBooksDir: '/new/ReadOn/Books' });
  expect(persist).toHaveBeenCalledWith(next);
});
test('rolls back root after failed settings write', async () => {
  const fs = fixture();
  await expect(
    copyDataAndSwitch(
      fs,
      '/old/ReadOn',
      '/new/ReadOn',
      files,
      settings,
      vi.fn().mockRejectedValue(Error('disk')),
      vi.fn(),
    ),
  ).rejects.toThrow('disk');
  expect(fs.setCustomRootDir.mock.calls).toEqual([['/new'], ['/old']]);
  expect(settings.customRootDir).toBe('/old');
});
test.each([
  'nested',
  'occupied',
  'incomplete',
])('never switches for %s destination', async (mode) => {
  const fs = fixture();
  if (mode === 'occupied') fs.createDir.mockRejectedValue(Error('exists'));
  if (mode === 'incomplete')
    fs.readDirectory.mockResolvedValueOnce(files).mockResolvedValueOnce([]);
  await expect(
    copyDataAndSwitch(
      fs,
      '/old/ReadOn',
      mode === 'nested' ? '/OLD/ReadOn/sub/ReadOn' : '/new/ReadOn',
      files,
      settings,
      vi.fn(),
      vi.fn(),
    ),
  ).rejects.toThrow();
  expect(fs.setCustomRootDir).not.toHaveBeenCalled();
  if (mode !== 'incomplete') expect(fs.copyFile).not.toHaveBeenCalled();
});
