// @vitest-environment node
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';

test('the side-by-side Windows install leaves existing associations alone', () => {
  const windows = JSON.parse(readFileSync('src-tauri/tauri.windows.conf.json', 'utf8'));
  const base = JSON.parse(readFileSync('src-tauri/tauri.conf.json', 'utf8'));
  expect(windows.bundle.fileAssociations).toEqual([]);
  expect(base.bundle.windows?.nsis?.installerHooks).toBeUndefined();
  expect(base.identifier).toBe('io.github.yyyyyylor.readon');
});
