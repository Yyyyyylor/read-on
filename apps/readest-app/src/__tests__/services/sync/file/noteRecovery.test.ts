// @vitest-environment node
import { expect, test, vi } from 'vitest';
import type { BookNote } from '@/types/book';
import { preserveNoteRevisions } from '@/services/sync/file/noteRecovery';
const note = (note: string, updatedAt: number) => ({ id: 'same', note, updatedAt }) as BookNote;

test('retains the losing revision in a local file regardless of which device won', async () => {
  const writeFile = vi.fn(async (_path: string, _base: string, _text: unknown) => {});
  const older = [note('first', 1)],
    newer = [note('edit', 2)];
  await preserveNoteRevisions({ writeFile }, 'book', older, newer);
  await preserveNoteRevisions({ writeFile }, 'book', newer, older);
  expect(writeFile.mock.calls[0]).toEqual(writeFile.mock.calls[1]);
  expect(writeFile.mock.calls[0]).toEqual([
    expect.stringMatching(/^note-recovery\/[0-9a-f]{64}\.json$/),
    'Data',
    JSON.stringify({ bookHash: 'book', note: older[0] }),
  ]);
  await preserveNoteRevisions({ writeFile }, 'book', newer, newer);
  expect(writeFile).toHaveBeenCalledTimes(2);
});
