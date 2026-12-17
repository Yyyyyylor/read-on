// @vitest-environment happy-dom
import { render, fireEvent, screen, cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SelectionAI } from '@/components/SelectionAI';
let data = '';
const request = vi.hoisted(() => vi.fn());
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => request }));
vi.mock('@/utils/bridge', () => ({
  getSecureItem: async () => ({ value: data }),
  setSecureItem: async ({ value }: { value: string }) => {
    data = value;
    return { success: true };
  },
  clearSecureItem: async () => {
    data = '';
    return { success: true };
  },
}));
afterEach(cleanup);
it('shows only the selected text, waits for consent, cancels on close and never refills the key', async () => {
  const { unmount } = render(<SelectionAI text='only me' onClose={() => {}} />);
  await screen.findByText('保存');
  fireEvent.change(screen.getByLabelText('Base URL'), {
    target: { value: 'https://example.invalid/v1' },
  });
  fireEvent.change(screen.getByLabelText('模型'), { target: { value: 'custom' } });
  fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'fixture' } });
  fireEvent.click(screen.getByText('保存'));
  await screen.findByText('only me');
  expect(request).not.toHaveBeenCalled();
  request.mockImplementation(
    (_url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
  );
  fireEvent.click(screen.getByText('解释'));
  await waitFor(() => expect(request).toHaveBeenCalledOnce());
  unmount();
  expect(request.mock.calls[0]![1].signal.aborted).toBe(true);
  render(<SelectionAI onClose={() => {}} />);
  await screen.findByDisplayValue('custom');
  expect((screen.getByLabelText('API Key') as HTMLInputElement).value).toBe('');
  fireEvent.click(screen.getByText('清除连接'));
  await screen.findByText('已清除连接。');
  expect(data).toBe('');
});
