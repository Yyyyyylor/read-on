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
  'reachable',
  'pending',
  'offline',
])('keeps logout local with a %s server', async (mode) => {
  if (mode === 'pending') network.mockImplementation(() => new Promise<Response>(() => {}));
  else if (mode === 'offline') network.mockRejectedValue(new Error('offline'));
  else network.mockResolvedValue(new Response(null, { status: 204 }));
  localStorage.setItem('library', 'sample');
  const { result } = renderHook(useAuth, { wrapper: AuthProvider });
  act(() =>
    result.current.login('test-token', { id: 'synthetic' } as Parameters<
      typeof result.current.login
    >[1]),
  );
  expect(result.current.user).toBeNull();
  await act(async () => {
    result.current.logout();
  });
  expect(result.current.token).toBeNull();
  expect(result.current.user).toBeNull();
  expect(localStorage.getItem('token')).toBeNull();
  expect(localStorage.getItem('refresh_token')).toBeNull();
  expect(localStorage.getItem('library')).toBe('sample');
  expect(network).not.toHaveBeenCalled();
});
