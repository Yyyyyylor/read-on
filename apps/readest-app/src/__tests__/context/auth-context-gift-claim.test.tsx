// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { User } from '@supabase/supabase-js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  claimGiftCards: vi.fn(),
  refreshSession: vi.fn(),
}));

vi.mock('@/utils/supabase', () => ({
  supabase: {
    auth: {
      onAuthStateChange: vi.fn(() => ({ data: { subscription: { unsubscribe: vi.fn() } } })),
      refreshSession: h.refreshSession,
      signOut: vi.fn().mockResolvedValue(undefined),
    },
  },
}));
vi.mock('posthog-js', () => ({ default: { identify: vi.fn() } }));
vi.mock('@/libs/payment/gift/client', () => ({ claimGiftCards: h.claimGiftCards }));

import { AuthProvider, useAuth } from '@/context/AuthContext';

const user = { id: 'user-1', email: 'sam@example.test', user_metadata: {} } as unknown as User;

const signIn = async () => {
  const { result } = renderHook(() => useAuth(), { wrapper: AuthProvider });
  act(() => result.current.login('token-1', user));
};

beforeEach(() => {
  localStorage.clear();
  h.refreshSession.mockResolvedValue({ data: { session: {} }, error: null });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it.each([
  1, 0,
])('does not contact the gift service for a cached login (available gifts %i)', async (count) => {
  h.claimGiftCards.mockResolvedValue(count);
  await signIn();
  expect(h.claimGiftCards).not.toHaveBeenCalled();
  expect(h.refreshSession).not.toHaveBeenCalled();
});
it('never attempts a claim or logs account errors while offline', async () => {
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    h.claimGiftCards.mockRejectedValue(new Error('offline'));
    await signIn();
    expect(h.claimGiftCards).not.toHaveBeenCalled();
    expect(h.refreshSession).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});
