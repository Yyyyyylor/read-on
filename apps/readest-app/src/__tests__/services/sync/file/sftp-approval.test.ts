// @vitest-environment node
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { expect, test, vi } from 'vitest';
import type { LocalStore } from '@/services/sync/file/localStore';
import { inspectApprovedLibrary } from '@/services/sync/providers/sftp/qualification';
vi.mock('@/services/environment', () => ({ isTauriAppPlatform: () => false }));
const store = {} as LocalStore;
const snapshot = (body: string) => ({
  body,
  revision: createHash('sha256').update(body).digest('hex'),
});
test('aborting while the native picker is open releases even a late approval', async () => {
  const controller = new AbortController();
  const readLibrary = vi.fn(),
    close = vi.fn(async () => {});
  const pending = inspectApprovedLibrary(
    async () => ({ readLibrary, close }),
    store,
    controller.signal,
  );
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  expect(close).toHaveBeenCalledTimes(1);
  expect(readLibrary).not.toHaveBeenCalled();
});
test('a failed parse releases the approval and never returns an empty library', async () => {
  const close = vi.fn(async () => {});
  await expect(
    inspectApprovedLibrary(
      async () => ({ readLibrary: async () => snapshot('{'), close }),
      store,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  expect(close).toHaveBeenCalledTimes(1);
});
test('cancel before opening never prompts or creates a connection', async () => {
  const open = vi.fn();
  await expect(inspectApprovedLibrary(open, store, AbortSignal.abort())).rejects.toMatchObject({
    code: 'AUTH_FAILED',
  });
  expect(open).not.toHaveBeenCalled();
});

const python = process.env['READ_ON_SFTP_TEST_PYTHON'];
const probe = process.env['READ_ON_SSH_PROBE'];
if (python && probe) {
  test.each([
    'cancel',
    'switch-active',
    'revoke-active',
    'read',
    'switch',
    'revoke',
    'read',
  ])('native profile through the engine — %s', async (mode) => {
    const controller = new AbortController();
    const child = spawn(python, ['-B', '../../scripts/sftp-prototype/profile_fixture.py'], {
      stdio: ['pipe', 'pipe', 'inherit'],
      env: { NODE_ENV: 'test', READ_ON_SSH_PROBE: probe, PYTHONNOUSERSITE: '1' },
    });
    const done = once(child, 'close');
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const next = async () => {
      const line = await lines.next();
      if (line.done) throw new Error('Fixture closed');
      return line.value as string;
    };
    const close = vi.fn(async () => {
      child.stdin.end('close\n');
      expect(await next()).toBe('closed');
      expect((await done)[0]).toBe(0);
    });
    try {
      expect(await next()).toBe('ready');
      const run = inspectApprovedLibrary(
        async () => ({
          close,
          readLibrary: async () => {
            child.stdin.write(mode + '\n');
            const response = await next();
            if (response === 'pending') {
              controller.abort();
              throw new Error('cancelled');
            }
            if (response === 'refused') throw new Error('expired');
            return snapshot(response);
          },
        }),
        store,
        controller.signal,
      );
      if (mode === 'read')
        expect(await run).toMatchObject({ updatedAt: 17, books: [{ hash: 'sample' }] });
      else
        await expect(run).rejects.toMatchObject({
          code: mode === 'cancel' || mode.endsWith('-active') ? 'AUTH_FAILED' : 'NETWORK',
        });
      expect(close).toHaveBeenCalledTimes(1);
      expect(child.exitCode).toBe(0);
    } finally {
      if (child.exitCode === null) child.stdin.end();
    }
  }, 90000);
}

test('closing an old approval never cancels another profile', async () => {
  const old = new AbortController();
  const current = new AbortController();
  const one = vi.fn(async () => {}),
    two = vi.fn(async () => {});
  let resume!: () => void;
  const hold = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const grant = (close: () => Promise<void>) => async () => ({
    close,
    readLibrary: async () => {
      await hold;
      return snapshot(JSON.stringify({ schemaVersion: 1, books: [], updatedAt: 4 }));
    },
  });
  const first = inspectApprovedLibrary(grant(one), store, old.signal);
  const second = inspectApprovedLibrary(grant(two), store, current.signal);
  await Promise.resolve();
  await Promise.resolve();
  old.abort();
  await Promise.resolve();
  expect(one).toHaveBeenCalledTimes(1);
  expect(two).not.toHaveBeenCalled();
  resume();
  await expect(first).rejects.toMatchObject({ code: 'AUTH_FAILED' });
  expect(await second).toMatchObject({ updatedAt: 4 });
  old.abort();
  expect(one).toHaveBeenCalledTimes(1);
  expect(two).toHaveBeenCalledTimes(1);
});
