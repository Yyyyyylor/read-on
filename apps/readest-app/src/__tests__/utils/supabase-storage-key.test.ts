// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

const checkOffline = async (url?: string) => {
  vi.resetModules();
  if (url) vi.stubEnv('SUPABASE_URL', url);
  vi.stubEnv('SUPABASE_ANON_KEY', 'anon-key');
  const { supabase } = await import('@/utils/supabase');
  expect(supabase.auth).toMatchObject({
    persistSession: false,
    autoRefreshToken: false,
    detectSessionInUrl: false,
  });
  expect((await supabase.auth.getSession()).data.session).toBeNull();
};

describe('supabase session storage key', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('defaults to the Readest Cloud project URL', () => {
    expect(atob(process.env['NEXT_PUBLIC_DEFAULT_SUPABASE_URL_BASE64']!)).toBe(
      'https://vbsyxfusjjqdxkjqlysc.supabase.co',
    );
  });

  it.each([
    'https://readest.supabase.co',
    'https://vbsyxfusjjqdxkjqlysc.supabase.co',
    'https://auth.readest.com',
  ])('disables session persistence for Readest Cloud at %s', async (url) => {
    await checkOffline(url);
  });

  it('disables session persistence for a self-hosted instance', async () => {
    await checkOffline('http://localhost:54321');
  });
});
