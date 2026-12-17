// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import SFTPTrial from '@/components/settings/integrations/SFTPTrial';
import StartupSignature from '@/app/library/components/StartupSignature';
import { leaveSFTPProfile } from '@/services/sync/providers/sftp/profileLifecycle';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));
vi.mock('@/services/environment', () => ({ isTauriAppPlatform: () => false }));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});
test('startup signature disappears after 300ms and stays gone on return', () => {
  vi.useFakeTimers();
  history.replaceState({}, '', '/');
  const first = render(<StartupSignature />);
  expect(screen.getByText('Where We Left Off')).toBeTruthy();
  act(() => vi.advanceTimersByTime(300));
  expect(screen.queryByText('Where We Left Off')).toBeNull();
  first.unmount();
  render(<StartupSignature />);
  expect(screen.queryByText('Where We Left Off')).toBeNull();
});
function setup() {
  render(<SFTPTrial />);
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('私测 · SFTP 合成书库'));
  for (const label of ['跳板指纹', '目标指纹']) {
    fireEvent.change(screen.getByLabelText(label), { target: { value: 'SHA256:' + label } });
  }
}
test('trial reads the approved sample via the engine without a local library', async () => {
  setup();
  vi.mocked(invoke).mockResolvedValueOnce({
    revision: 'a'.repeat(64),
    body: JSON.stringify({
      schemaVersion: 1,
      updatedAt: 1,
      books: [{ hash: 'android', updatedAt: 1 }],
    }),
  });
  fireEvent.click(screen.getByText('写入并回读本机样本'));
  expect(await screen.findByText('已回读 · android')).toBeTruthy();
  expect(invoke).toHaveBeenCalledWith('sftp_trial', {
    action: 'sync',
    config: expect.stringContaining('ProxyJump relay'),
    jump: 'SHA256:跳板指纹',
    target: 'SHA256:目标指纹',
  });
});
test('leaving the library invalidates pending native approval and ignores a late result', async () => {
  setup();
  let done!: (value: null) => void;
  vi.mocked(invoke).mockReturnValueOnce(
    new Promise((resolve) => {
      done = resolve;
    }),
  );
  fireEvent.click(screen.getByText('读取测试索引'));
  await leaveSFTPProfile();
  expect(invoke).toHaveBeenCalledWith('sftp_invalidate_profile');
  await act(async () => done(null));
  expect(screen.getByRole('status').textContent).toContain('已取消');
});
