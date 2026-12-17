// @vitest-environment node
import { test, expect } from 'vitest';
import { readFileSync } from 'node:fs';

test('Read On does not register playback, store billing or package installation', () => {
  const manifest = readFileSync('src-tauri/gen/android/app/src/main/AndroidManifest.xml', 'utf8');
  expect(manifest).not.toMatch(
    /MediaPlaybackService|MediaBrowserService|carAppMetaName|FOREGROUND_SERVICE_MEDIA_PLAYBACK|vending.BILLING|REQUEST_INSTALL_PACKAGES/,
  );
  expect(manifest).toContain('android:allowBackup="false"');
  expect(manifest).toContain('android:scheme="readon"');
});
