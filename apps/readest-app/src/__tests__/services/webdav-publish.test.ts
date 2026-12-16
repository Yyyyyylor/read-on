// @vitest-environment happy-dom
import { afterEach, expect, test, vi } from 'vitest';
import { publishBookFile } from '@/services/sync/providers/webdav/client';

const config = { serverUrl: 'https://dav.example/base', username: 'test', password: 'test' };
const path = '/Readest/books/h/A B.pdf';
afterEach(() => vi.unstubAllGlobals());

test.each(['interrupted', 'short', 'race', 'complete'])('staged upload: %s', async (scenario) => {
  const requests: string[] = [];
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    requests.push(init.method!);
    expect(url).toMatch(/^https:\/\/dav.example\/base\/Readest\/books\/h\/uploads/);
    if (init.method === 'HEAD')
      return new Response(null, {
        headers: {
          'content-length': scenario === 'short' ? '5' : '1000000000',
        },
      });
    if (init.method === 'MOVE') {
      const headers = new Headers(init.headers);
      expect(headers.get('Destination')).toBe('https://dav.example/base/Readest/books/h/A%20B.pdf');
      expect(headers.get('Overwrite')).toBe('F');
      return new Response(null, { status: scenario === 'race' ? 412 : 201 });
    }
    return new Response(null, { status: 201 });
  });
  vi.stubGlobal('fetch', fetch);
  const publish = publishBookFile(config, path, 1000000000, async (temporary) => {
    expect(temporary).toMatch(/^\/Readest\/books\/h\/uploads\/.+\.part$/);
    if (scenario === 'interrupted') throw new Error('disconnected');
  });
  if (scenario === 'complete') await publish;
  else await expect(publish).rejects.toThrow();
  expect(requests).toEqual(
    {
      interrupted: ['MKCOL', 'DELETE'],
      short: ['MKCOL', 'HEAD', 'DELETE'],
      race: ['MKCOL', 'HEAD', 'MOVE', 'DELETE'],
      complete: ['MKCOL', 'HEAD', 'MOVE'],
    }[scenario],
  );
});
