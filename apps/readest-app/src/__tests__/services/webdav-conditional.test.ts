import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FileSyncError } from '@/services/sync/file/provider';
import { createWebDAVProvider } from '@/services/sync/providers/webdav/WebDAVProvider';
import {
  WebDAVRequestError,
  getFileVersioned,
  isStrongETag,
  putFileConditional,
} from '@/services/sync/providers/webdav/client';
import type { WebDAVSettings } from '@/types/settings';

vi.mock('@/services/environment', () => ({
  isTauriAppPlatform: () => false,
}));

const TEST_SETTINGS: WebDAVSettings = {
  enabled: true,
  serverUrl: 'https://dav.example.test/remote.php/dav',
  username: 'alice',
  password: 'secret',
  rootPath: '/Readest',
  syncBooks: false,
};

const TEST_CONFIG = {
  serverUrl: TEST_SETTINGS.serverUrl,
  username: TEST_SETTINGS.username,
  password: TEST_SETTINGS.password,
};

const makeResponse = (
  status: number,
  body: string | null = '',
  headers: Record<string, string> = {},
): Response => {
  // Fetch Response disallows a body for 204/304 statuses.
  const payload = status === 204 || status === 304 ? null : body;
  return new Response(payload, { status, headers });
};

describe('WebDAV conditional read/write', () => {
  let fetchSpy: ReturnType<typeof vi.fn<typeof window.fetch>>;

  beforeEach(() => {
    fetchSpy = vi.fn<typeof window.fetch>();
    vi.spyOn(window, 'fetch').mockImplementation(fetchSpy);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const getCall = (
    index = 0,
  ): { url: string; method?: string; body?: BodyInit | null; headers: Record<string, string> } => {
    const call = fetchSpy.mock.calls[index];
    expect(call).toBeDefined();
    const [input, init] = call!;
    return {
      url: String(input),
      method: init?.method,
      body: init?.body,
      headers: (init?.headers ?? {}) as Record<string, string>,
    };
  };

  describe('isStrongETag', () => {
    it('accepts valid RFC 9110 strong ETags', () => {
      expect(isStrongETag('"abc"')).toBe(true);
      expect(isStrongETag('"AbC-123/v1:42"')).toBe(true);
      expect(isStrongETag('"W/inside-quotes"')).toBe(true);
      expect(isStrongETag('"65f1a2-104-6123456789abc"')).toBe(true);
    });

    it('rejects weak, empty, unquoted, wildcard, or malformed ETags', () => {
      const invalid: unknown[] = [
        null,
        undefined,
        123,
        '',
        '   ',
        '""',
        '*',
        'abc',
        'W/"abc"',
        'w/"abc"',
        'W/""',
        '"abc',
        'abc"',
        ' "abc" ',
        '"a b"',
        '"a", "b"',
        '"a""b"',
        '"abc"\r\nX-Injected: 1',
        '"abc\ndef"',
        '"abc\x00def"',
        '"abc\x7fdef"',
      ];
      for (const value of invalid) {
        expect(isStrongETag(value), `expected ${JSON.stringify(value)} to be rejected`).toBe(false);
      }
    });
  });

  describe('readVersionedText', () => {
    it('reads raw text and verbatim strong ETag from a single GET 200 response', async () => {
      const rawBody = '  {\n  "v": 1, "note": "原文保留"\n}  \n';
      const strongEtag = '"AbC-123/v1"';
      fetchSpy.mockResolvedValueOnce(makeResponse(200, rawBody, { ETag: strongEtag }));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      const result = await provider.readVersionedText!('/Readest/state.json');

      expect(result).toStrictEqual({ text: rawBody, etag: strongEtag });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const { url, method } = getCall(0);
      expect(url).toBe('https://dav.example.test/remote.php/dav/Readest/state.json');
      expect(method).toBe('GET');
    });

    it('preserves empty string text on GET 200 without collapsing to null', async () => {
      fetchSpy.mockResolvedValueOnce(makeResponse(200, '', { ETag: '"empty-1"' }));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      const result = await provider.readVersionedText!('/Readest/empty.txt');

      expect(result).toStrictEqual({ text: '', etag: '"empty-1"' });
    });

    it('remains readable when ETag is weak, missing, or malformed, omitting etag', async () => {
      const cases: Array<Record<string, string>> = [
        { ETag: 'W/"weak-1"' },
        { ETag: 'w/"weak-lower"' },
        {},
        { ETag: 'unquoted-etag' },
        { ETag: '""' },
        { ETag: '*' },
        { ETag: '"a", "b"' },
      ];

      const provider = createWebDAVProvider(TEST_SETTINGS);
      for (const headers of cases) {
        fetchSpy.mockResolvedValueOnce(makeResponse(200, 'payload', headers));
        const result = await provider.readVersionedText!('/Readest/state.json');
        expect(result).toStrictEqual({ text: 'payload' });
        expect(result?.etag).toBeUndefined();
      }
    });

    it('returns null only on 404', async () => {
      fetchSpy.mockResolvedValueOnce(makeResponse(404, 'Not Found'));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      const result = await provider.readVersionedText!('/Readest/missing.json');

      expect(result).toBeNull();
    });

    it.each([
      [204, 'UNKNOWN'],
      [206, 'UNKNOWN'],
      [207, 'UNKNOWN'],
      [304, 'UNKNOWN'],
      [400, 'UNKNOWN'],
      [401, 'AUTH_FAILED'],
      [403, 'AUTH_FAILED'],
      [410, 'UNKNOWN'],
      [500, 'UNKNOWN'],
      [503, 'UNKNOWN'],
    ] as const)('rejects GET status %i with FileSyncError(%s) and no retries', async (status, code) => {
      fetchSpy.mockResolvedValueOnce(makeResponse(status, 'error body'));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await expect(provider.readVersionedText!('/Readest/state.json')).rejects.toMatchObject({
        name: 'FileSyncError',
        code,
        status,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('maps network errors to FileSyncError(NETWORK)', async () => {
      fetchSpy.mockRejectedValueOnce(new TypeError('Failed to fetch'));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await expect(provider.readVersionedText!('/Readest/state.json')).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'NETWORK',
        status: undefined,
      });
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  });

  describe('writeConditionalText', () => {
    it('sends If-None-Match: * (and no If-Match) when etag is null', async () => {
      fetchSpy.mockResolvedValueOnce(makeResponse(201, ''));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await provider.writeConditionalText!('/Readest/state.json', '{"a":1}', null);

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const { url, method, body, headers } = getCall(0);
      expect(url).toBe('https://dav.example.test/remote.php/dav/Readest/state.json');
      expect(method).toBe('PUT');
      expect(body).toBe('{"a":1}');
      expect(headers['If-None-Match']).toBe('*');
      expect(headers['If-Match']).toBeUndefined();
      expect(headers['Content-Type']).toBe('application/json; charset=utf-8');
    });

    it('sends verbatim strong ETag in If-Match (and no If-None-Match)', async () => {
      fetchSpy.mockResolvedValueOnce(makeResponse(204, null));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await provider.writeConditionalText!('/Readest/state.json', '{"a":2}', '"AbC-123/v1"');

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const { method, headers } = getCall(0);
      expect(method).toBe('PUT');
      expect(headers['If-Match']).toBe('"AbC-123/v1"');
      expect(headers['If-None-Match']).toBeUndefined();
    });

    it.each([200, 201, 204])('succeeds on PUT status %i', async (status) => {
      fetchSpy.mockResolvedValueOnce(makeResponse(status, ''));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', '"v1"'),
      ).resolves.toBeUndefined();
    });

    it.each([
      ['weak uppercase', 'W/"abc"'],
      ['weak lowercase', 'w/"abc"'],
      ['empty string', ''],
      ['whitespace only', '   '],
      ['empty quotes', '""'],
      ['wildcard', '*'],
      ['unquoted', 'abc'],
      ['unmatched quote', '"abc'],
      ['surrounding spaces', ' "abc" '],
      ['inner space', '"a b"'],
      ['etag list', '"a", "b"'],
      ['crlf injection', '"abc"\r\nX-Injected: 1'],
      ['undefined', undefined as unknown as string],
    ])('rejects write without network I/O when etag is %s', async (_label, badEtag) => {
      const provider = createWebDAVProvider(TEST_SETTINGS);

      let caught: unknown;
      try {
        await provider.writeConditionalText!('/Readest/state.json', '{}', badEtag);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(FileSyncError);
      expect((caught as FileSyncError).code).toBe('UNKNOWN');
      expect((caught as FileSyncError).status).toBeUndefined();
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('maps HTTP 412 to FileSyncError(CONFLICT) for both null and strong etag without retrying', async () => {
      const provider = createWebDAVProvider(TEST_SETTINGS);

      fetchSpy.mockResolvedValueOnce(makeResponse(412, 'Precondition Failed'));
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', null),
      ).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'CONFLICT',
        status: 412,
      });

      fetchSpy.mockResolvedValueOnce(makeResponse(412, 'Precondition Failed'));
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', '"v1"'),
      ).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'CONFLICT',
        status: 412,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });

    it.each([
      408, 429, 500, 502, 503, 504,
    ])('does not blindly retry conditional PUT on transient HTTP %i', async (status) => {
      fetchSpy.mockResolvedValue(makeResponse(status, 'transient error'));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', '"v1"'),
      ).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'UNKNOWN',
        status,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('does not blindly retry conditional PUT on network failure', async () => {
      fetchSpy.mockRejectedValue(new TypeError('Connection reset'));

      const provider = createWebDAVProvider(TEST_SETTINGS);
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', '"v1"'),
      ).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'NETWORK',
        status: undefined,
      });

      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('maps 401/403 to AUTH_FAILED and 409 to CONFLICT', async () => {
      const provider = createWebDAVProvider(TEST_SETTINGS);

      fetchSpy.mockResolvedValueOnce(makeResponse(401, 'Unauthorized'));
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', '"v1"'),
      ).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'AUTH_FAILED',
        status: 401,
      });

      fetchSpy.mockResolvedValueOnce(makeResponse(409, 'Conflict'));
      await expect(
        provider.writeConditionalText!('/Readest/state.json', '{}', '"v1"'),
      ).rejects.toMatchObject({
        name: 'FileSyncError',
        code: 'CONFLICT',
        status: 409,
      });
    });

    it('surfaces WebDAVRequestError(CONFLICT, 412) from client putFileConditional', async () => {
      fetchSpy.mockResolvedValueOnce(makeResponse(412, 'Precondition Failed'));

      let caught: unknown;
      try {
        await putFileConditional(TEST_CONFIG, '/Readest/state.json', '{}', '"v1"');
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeInstanceOf(WebDAVRequestError);
      expect((caught as WebDAVRequestError).code).toBe('CONFLICT');
      expect((caught as WebDAVRequestError).status).toBe(412);
    });

    it('reads via client getFileVersioned directly', async () => {
      fetchSpy.mockResolvedValueOnce(makeResponse(200, 'hello', { ETag: '"tag-1"' }));

      const res = await getFileVersioned(TEST_CONFIG, '/Readest/hello.txt');
      expect(res).toStrictEqual({ text: 'hello', etag: '"tag-1"' });
    });
  });

  describe('legacy readText / writeText compatibility', () => {
    it('keeps readText returning text on 200 and null on 404', async () => {
      const provider = createWebDAVProvider(TEST_SETTINGS);

      fetchSpy.mockResolvedValueOnce(makeResponse(200, '{"legacy":true}', { ETag: '"e1"' }));
      expect(await provider.readText('/Readest/legacy.json')).toBe('{"legacy":true}');

      fetchSpy.mockResolvedValueOnce(makeResponse(404, 'Not Found'));
      expect(await provider.readText('/Readest/missing.json')).toBeNull();
    });

    it('keeps writeText sending unconditional PUT without If-Match / If-None-Match', async () => {
      const provider = createWebDAVProvider(TEST_SETTINGS);
      fetchSpy.mockResolvedValueOnce(makeResponse(201, ''));

      await provider.writeText('/Readest/legacy.json', 'plain', 'text/plain; charset=utf-8');

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      const { method, headers } = getCall(0);
      expect(method).toBe('PUT');
      expect(headers['Content-Type']).toBe('text/plain; charset=utf-8');
      expect(headers['If-Match']).toBeUndefined();
      expect(headers['If-None-Match']).toBeUndefined();
    });

    it('keeps legacy writeText transient retry behavior intact', async () => {
      vi.useFakeTimers();
      try {
        const provider = createWebDAVProvider(TEST_SETTINGS);
        fetchSpy
          .mockResolvedValueOnce(makeResponse(503, 'Busy'))
          .mockResolvedValueOnce(makeResponse(201, ''));

        const promise = provider.writeText('/Readest/legacy.json', '{}');
        await vi.advanceTimersByTimeAsync(500);
        await expect(promise).resolves.toBeUndefined();
        expect(fetchSpy).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
