// @vitest-environment node
import { createServer } from 'node:http';
import { once } from 'node:events';
import { expect, test, vi } from 'vitest';
import { askSelection, saveConnection } from '@/services/ai/selection';

let data = '';
vi.mock('@/utils/bridge', () => ({
  getSecureItem: async () => ({ value: data }),
  setSecureItem: async ({ value }: { value: string }) => {
    data = value;
    return { success: true };
  },
}));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => globalThis.fetch }));

test('OpenAI compatible loopback receives one chat request and cannot redirect the key', async () => {
  const paths: string[] = [];
  let auth = '';
  let payload = '';
  const server = createServer((req, res) => {
    paths.push(req.url!);
    if (paths.length === 1) {
      auth = req.headers.authorization ?? '';
      req.on('data', (chunk) => (payload += chunk));
      req.on('end', () => res.end(JSON.stringify({ choices: [{ message: { content: '译文' } }] })));
    } else {
      res.writeHead(307, { Location: '/other' });
      res.end();
    }
  });
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('loopback server unavailable');
    await saveConnection({
      baseUrl: 'http://127.0.0.1:' + addr.port + '/v1/',
      apiKey: 'local-fixture',
      model: 'small',
    });
    const signal = new AbortController().signal;
    expect(await askSelection('翻译', 'sample', signal)).toBe('译文');
    expect(auth).toBe('Bearer local-fixture');
    expect(JSON.parse(payload).messages[1]).toEqual({ role: 'user', content: 'sample' });
    expect(payload).not.toContain('local-fixture');
    await expect(askSelection('总结', 'sample', signal)).rejects.toThrow('连接失败');
    expect(paths).toEqual(['/v1/chat/completions', '/v1/chat/completions']);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
