import { beforeEach, expect, it, vi } from 'vitest';
import {
  askSelection,
  getConnectionInfo,
  removeConnection,
  saveConnection,
} from '@/services/ai/selection';
const request = vi.hoisted(() => vi.fn());
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => request }));
let saved: string | undefined;
vi.mock('@/utils/bridge', () => ({
  getSecureItem: async () => ({ value: saved }),
  setSecureItem: async ({ value }: { value: string }) => {
    saved = value;
    return { success: true };
  },
  clearSecureItem: async () => {
    saved = undefined;
    return { success: true };
  },
}));
const config = { baseUrl: 'https://example.invalid/v1', model: 'custom', apiKey: 'fixture' };
beforeEach(async () => {
  request.mockReset();
  await saveConnection(config);
});
it.each([
  '翻译',
  '解释',
  '总结',
] as const)('only submits the selection on demand for %s', async (task) => {
  expect(await getConnectionInfo()).toEqual({ model: 'custom', baseUrl: config.baseUrl });
  expect(request).not.toHaveBeenCalled();
  request.mockResolvedValue(Response.json({ choices: [{ message: { content: 'ok' } }] }));
  const signal = new AbortController().signal;
  expect(await askSelection(task, 'excerpt', signal)).toBe('ok');
  expect(request).toHaveBeenCalledTimes(1);
  const [url, options] = request.mock.calls[0]!;
  expect(url).toBe(config.baseUrl + '/chat/completions');
  expect(options).toMatchObject({
    signal,
    redirect: 'error',
    maxRedirections: 0,
    headers: { Authorization: 'Bearer fixture' },
  });
  expect(JSON.parse(options.body)).toEqual({
    model: 'custom',
    stream: false,
    messages: [
      { role: 'system', content: expect.stringContaining(task) },
      { role: 'user', content: 'excerpt' },
    ],
  });
});
it('never moves a saved secret to another address', async () => {
  await expect(
    saveConnection({ ...config, baseUrl: 'https://else.invalid', apiKey: '' }),
  ).rejects.toThrow('API Key');
  await expect(saveConnection({ ...config, baseUrl: 'http://example.invalid' })).rejects.toThrow(
    'HTTPS',
  );
  await removeConnection();
  expect(await getConnectionInfo()).toBeNull();
});
it.each([401, 403])('masks upstream errors %i', async (status) => {
  request.mockResolvedValue(new Response('fixture', { status }));
  await expect(askSelection('解释', 'text', new AbortController().signal)).rejects.toThrow(
    /^认证失败，请检查 API Key 和模型权限。$/,
  );
});
it('sanitizes network errors', async () => {
  request.mockRejectedValue(new Error('fixture'));
  await expect(askSelection('总结', 'text', new AbortController().signal)).rejects.toThrow(
    /^连接失败，请检查网络和服务地址。$/,
  );
});
it('cancels a pending request', async () => {
  const c = new AbortController();
  request.mockImplementation(
    (_url, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason));
        c.abort();
      }),
  );
  await expect(askSelection('解释', 'text', c.signal)).rejects.toMatchObject({
    name: 'AbortError',
  });
});
