// @vitest-environment node
import { test, expect, vi } from 'vitest';
import { listenForNativeApproval } from '@/services/sync/providers/sftp/qualification';
import type { LocalStore } from '@/services/sync/file/localStore';
const { listen, invoke } = vi.hoisted(() => ({ listen: vi.fn(), invoke: vi.fn() }));
vi.mock('@tauri-apps/api/event', () => ({ listen }));
vi.mock('@tauri-apps/api/core', () => ({ invoke }));
vi.mock('@/services/environment', () => ({ isTauriAppPlatform: () => false }));
test('window only reads approved snapshots and disposes a pending request by its own tag', async () => {
  const off = vi.fn(),
    report = vi.fn();
  listen.mockResolvedValue(off);
  const dispose = await listenForNativeApproval({} as LocalStore, report);
  const [name, receive] = listen.mock.calls[0]!;
  expect(name).toBe('sftp-library-approved');
  const tag = '12345678-1234-4234-8234-123456789abc';
  const other = '22345678-1234-4234-8234-123456789abc';
  const index = {
    body: JSON.stringify({ schemaVersion: 1, updatedAt: 8, books: [] }),
    revision: 'a'.repeat(64),
  };
  let finish!: (value: typeof index) => void;
  invoke
    .mockResolvedValueOnce(index)
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce(undefined);
  await receive({ payload: tag });
  expect(report).toHaveBeenCalledWith(0);
  const pending = receive({ payload: other });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  dispose();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(4));
  finish(index);
  await pending;
  expect(report).toHaveBeenCalledTimes(1);
  expect(off).toHaveBeenCalledTimes(1);
  expect(invoke.mock.calls).toEqual([
    ['sftp_read_approved', { tag }],
    ['sftp_close_approved', { tag }],
    ['sftp_read_approved', { tag: other }],
    ['sftp_close_approved', { tag: other }],
  ]);
});

test('library departure aborts the old read and invalidates pending native selections', async () => {
  const { leaveSFTPProfile } = await import('@/services/sync/providers/sftp/profileLifecycle');
  const report = vi.fn();
  listen.mockReset().mockResolvedValue(() => {});
  let finish!: (result: unknown) => void;
  invoke.mockReset().mockImplementation(async (command) => {
    if (command === 'sftp_read_approved')
      return new Promise((resolve) => {
        finish = resolve;
      });
    return undefined;
  });
  const dispose = await listenForNativeApproval({} as LocalStore, report);
  const tag = '32345678-1234-4234-8234-123456789abc';
  const pending = listen.mock.calls[0]![1]({ payload: tag });
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
  await leaveSFTPProfile();
  expect(invoke).toHaveBeenCalledWith('sftp_invalidate_profile');
  expect(invoke).toHaveBeenCalledWith('sftp_close_approved', { tag });
  finish({ body: '{"schemaVersion":1,"updatedAt":19,"books":[]}', revision: 'd'.repeat(64) });
  await pending;
  expect(report).not.toHaveBeenCalled();
  dispose();
  invoke.mockClear();
  await leaveSFTPProfile();
  expect(invoke).not.toHaveBeenCalled();
});
