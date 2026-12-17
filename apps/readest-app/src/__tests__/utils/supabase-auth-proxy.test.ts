// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const CLOUD_URL = 'https://vbsyxfusjjqdxkjqlysc.supabase.co';

const fetchMock = vi.fn<typeof fetch>();

const session = {
  access_token: 'access',
  refresh_token: 'refresh',
  expires_in: 3600,
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  token_type: 'bearer',
  user: { id: 'user', aud: 'authenticated', app_metadata: {}, user_metadata: {} },
};

const loadClient = async (url: string) => {
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', url);
  vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', 'anon-key');
  const { supabase } = await import('@/utils/supabase');
  return supabase;
};

const requestedUrls = () => fetchMock.mock.calls.map(([input]) => String(input));

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(session), { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('Readest Cloud auth routing (#6416)', () => {
  it.each([
    CLOUD_URL,
    'https://self-hosted.example.test',
  ])('blocks password login for %s', async (url) => {
    const client = await loadClient(url);
    const { error, data } = await client.auth.signInWithPassword({
      email: 'a@example.test',
      password: 'sample',
    });
    expect(error).toBeTruthy();
    expect(data.session).toBeNull();
    expect(requestedUrls()).toEqual([]);
  });
  it.each([
    'available',
    'unreachable',
    'timeout',
    'rejected',
  ])('blocks refresh without proxy or direct fallback (%s)', async (mode) => {
    vi.useFakeTimers();
    if (mode === 'unreachable') fetchMock.mockRejectedValue(new Error('offline'));
    if (mode === 'timeout') fetchMock.mockImplementation(() => new Promise<Response>(() => {}));
    if (mode === 'rejected') fetchMock.mockResolvedValue(new Response('{}', { status: 400 }));
    const client = await loadClient(CLOUD_URL);
    const pending = client.auth.refreshSession({ refresh_token: 'sample' });
    await vi.advanceTimersByTimeAsync(30000);
    expect(requestedUrls()).toEqual([]);
    const { data, error } = await pending;
    expect(error).toBeTruthy();
    expect(data.session).toBeNull();
  });
  it('signs out without a proxy request', async () => {
    const client = await loadClient(CLOUD_URL);
    await client.auth.signOut({ scope: 'local' });
    expect((await client.auth.getSession()).data.session).toBeNull();
    expect(requestedUrls()).toEqual([]);
  });
  it('blocks other auth calls too', async () => {
    const { auth } = await loadClient(CLOUD_URL);
    for (const response of [
      await auth.signInWithOtp({ email: 'a@b.c' }),
      await auth.signUp({ email: 'a@b.c', password: 'pw' }),
      await auth.resetPasswordForEmail('a@b.c'),
      await auth.signInWithIdToken({ provider: 'apple', token: 'id-token' }),
    ])
      expect(response.error).toBeTruthy();
    expect(requestedUrls()).toEqual([]);
  });
  it('keeps OAuth on the Supabase host, where its callback lands', async () => {
    const supabase = await loadClient(CLOUD_URL);

    const { data } = await supabase.auth.signInWithOAuth({
      provider: 'google',
      options: { skipBrowserRedirect: true },
    });

    expect(data.url?.startsWith(`${CLOUD_URL}/auth/v1/authorize`)).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
