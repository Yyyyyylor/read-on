import { test, expect, vi } from 'vitest';
import { loadBookConfig } from '@/services/bookService';
import type { FileSystem } from '@/types/system';
import type { SystemSettings } from '@/types/settings';
import type { Book } from '@/types/book';
test('reader initializes only missing configs and propagates metadata, read and decode failures', async () => {
  const exists = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockRejectedValueOnce(Error('stat denied'))
    .mockResolvedValue(true);
  const readFile = vi.fn().mockRejectedValueOnce(Error('read failed')).mockResolvedValueOnce('{');
  const load = () =>
    loadBookConfig(
      { exists, readFile } as unknown as FileSystem,
      { hash: 'example', format: 'EPUB' } as Book,
      {} as SystemSettings,
    );
  await expect(load()).resolves.toHaveProperty('viewSettings');
  expect(exists).toHaveBeenCalledWith('example/config.json', 'Books', true);
  expect(readFile).not.toHaveBeenCalled();
  await expect(load()).rejects.toThrow('stat denied');
  await expect(load()).rejects.toThrow('read failed');
  await expect(load()).rejects.toThrow();
});
