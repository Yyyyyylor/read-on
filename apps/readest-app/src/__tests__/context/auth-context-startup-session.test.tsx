// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AuthProvider, useAuth } from '@/context/AuthContext';
const network = vi.fn<typeof fetch>();
beforeEach(() => {
  localStorage.clear();
  network.mockReset();
  vi.stubGlobal('fetch', network);
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});
it.each([
  'offline',
  'rejected',
  'app token only',
  'empty',
])('never restores an upstream session at launch (%s)', async (mode) => {
  if (mode === 'offline') network.mockRejectedValue(new Error('offline'));
  else network.mockResolvedValue(new Response('{}', { status: mode === 'rejected' ? 401 : 200 }));
  if (mode !== 'empty') {
    localStorage.setItem('token', 'access-token-a');
    localStorage.setItem('refresh_token', 'refresh-token-a');
    localStorage.setItem('user', JSON.stringify({ id: 'sample' }));
    if (mode !== 'app token only')
      localStorage.setItem(
        'sb-readest-auth-token',
        JSON.stringify({
          access_token: 'access-token-a',
          refresh_token: 'refresh-token-a',
          expires_at: 1,
          user: { id: 'sample' },
        }),
      );
  }
  const { result } = renderHook(useAuth, { wrapper: AuthProvider });
  expect(result.current.token).toBeNull();
  network.mockResolvedValue(new Response('{}'));
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    expect(await result.current.refresh()).toBe(false);
  });
  expect(result.current.token).toBeNull();
  expect(result.current.user).toBeNull();
  expect(network).not.toHaveBeenCalled();
});
