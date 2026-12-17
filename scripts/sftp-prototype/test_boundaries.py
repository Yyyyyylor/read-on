"""Additional loopback and source checks. Never register a provider from these."""
import asyncio
import hashlib
import json
import re
from pathlib import Path
import unittest
import uuid

import asyncssh

import test_transfer

APP = Path(__file__).resolve().parents[2] / 'apps' / 'readest-app'
BRIDGE = APP / 'src-tauri/plugins/tauri-plugin-native-bridge'


async def read(sftp, name):
    async with sftp.open(name, 'rb') as stream:
        return await stream.read()


async def stage(sftp, body):
    name = uuid.uuid4().hex + '.part'
    async with sftp.open(name, 'xb') as stream:
        await stream.write(body)
    return name


def digest(body):
    return hashlib.sha256(body).hexdigest()


def revision(parent, books):
    return json.dumps({'parent': parent, 'books': sorted(books)}, sort_keys=True).encode()


async def publish(sftp, parent, books):
    # Test-only proposal. A parent can have exactly one immutable successor
    # ONLY IF the server enforces atomic no-replace publication.
    body = revision(parent, books)
    name = await stage(sftp, body)
    await sftp.rename(name, parent + '.next')
    return body


class IndexChecks(unittest.IsolatedAsyncioTestCase):
    # Reuse generated servers and keys without rerunning the earlier suite.
    asyncSetUp = test_transfer.Probe.asyncSetUp
    approve = test_transfer.Probe.approve
    session = test_transfer.Probe.session

    async def test_stale_replace_loses_peer(self):
        # Negative control. A second successful rename can destroy an edit
        # even if both writers checked the digest before publication.
        await self.approve()
        async with self.session() as (a, _), self.session() as (b, _):
            for name in ('library.json', 'config.json'):
                original = b'[]'
                await a.rename(await stage(a, original), name)
                first = await stage(a, b'["a"]')
                second = await stage(b, b'["b"]')
                self.assertEqual(await read(a, name), original)
                self.assertEqual(await read(b, name), original)
                await a.posix_rename(first, name)
                await b.posix_rename(second, name)
                self.assertEqual(await read(a, name), b'["b"]')

    async def test_single_successor_rebase_and_replay(self):
        await self.approve()
        parent = digest(revision(None, []))
        async with self.session() as (a, _), self.session() as (b, _):
            results = await asyncio.gather(publish(a, parent, ['a']),
                                           publish(b, parent, ['b']),
                                           return_exceptions=True)
            self.assertEqual(sum(isinstance(r, asyncssh.SFTPError) for r in results), 1)
            first = await read(a, parent + '.next')
            self.assertIn(first, results)
            winner = json.loads(first)
            self.assertEqual(winner['parent'], parent)
            self.assertEqual(len(winner['books']), 1)
            pending = {'a', 'b'} - set(winner['books'])
            merged = await publish(b, digest(first), set(winner['books']) | pending)
            with self.assertRaises(asyncssh.SFTPError):
                await publish(a, parent, ['stale'])
        # A fresh connection has no in-memory state or ACK to rely on.
        async with self.session() as (reader, _):
            self.assertEqual(await read(reader, parent + '.next'), first)
            tip = await read(reader, digest(first) + '.next')
            self.assertEqual(tip, merged)
            self.assertEqual(json.loads(tip)['books'], ['a', 'b'])

    async def test_disconnect_before_commit(self):
        await self.approve()
        parent = digest(revision(None, []))
        async with self.session() as (writer, conn):
            await stage(writer, revision(parent, ['abandoned']))
            conn.abort()
        async with self.session() as (reader, _):
            with self.assertRaises(asyncssh.SFTPNoSuchFile):
                await read(reader, parent + '.next')
            body = await publish(reader, parent, ['retry'])
            self.assertEqual(await read(reader, parent + '.next'), body)


class NativeBoundary(unittest.TestCase):
    """Static prerequisites and the disabled boundary, not device attestation."""

    def test_windows_store_and_large_key_limit(self):
        desktop = (BRIDGE / 'src/desktop.rs').read_text()
        self.assertIn('windows_native_keyring_store::Store::new()', desktop)
        self.assertIn('Read On Safe Storage', desktop)
        # This fixture tests size only. The limit is documented by the
        # repository's desktop bridge. No credential is written to the OS.
        generated = asyncssh.generate_private_key('ssh-rsa', key_size=4096)
        self.assertGreater(len(generated.export_private_key('openssh')), 2560)

    def test_android_storage_and_backup_flags(self):
        kotlin = (BRIDGE / 'android/src/main/java/NativeBridgePlugin.kt').read_text()
        storage = kotlin.split('private fun openSecureItemsPrefs()', 1)[1].split('@Command', 1)[0]
        self.assertIn('MasterKey.KeyScheme.AES256_GCM', storage)
        self.assertIn('EncryptedSharedPreferences.create(', storage)
        manifest = APP / 'src-tauri/gen/android/app/src/main/AndroidManifest.xml'
        self.assertIn('android:allowBackup="false"', manifest.read_text())

    def test_no_sftp_secret_in_renderer_configuration(self):
        # Registration is now present. Check the actual release boundary
        # and the renderer settings projection, rather than the spelling.
        policy = (APP / 'src/services/sync/cloudSyncProvider.ts').read_text()
        self.assertRegex(policy, r"SUPPORTED_FILE_SYNC_BACKENDS:[^=]+= \['webdav'\]")
        self.assertNotIn('sftp', (APP / 'src/utils/bridge.ts').read_text().lower())
        lines = (APP / 'src-tauri/src/lib.rs').read_text().splitlines()
        registrations = [i for i, line in enumerate(lines) if 'sftp::' in line]
        self.assertEqual([lines[i].strip() for i in registrations], [
            'sftp::picker::sftp_trial,', 'sftp::approval::sftp_invalidate_profile,',
            'app.manage(sftp::approval::Owner::default());'])
        for i in registrations:
            self.assertEqual(lines[i-1].strip(), '#[cfg(all(feature = "sftp-trial", not(test), any(target_os = "android", target_os = "windows")))]')
        import tomllib
        features = tomllib.loads((APP / 'src-tauri/Cargo.toml').read_text())['features']
        self.assertNotIn('sftp-trial', features['default'])
        settings = (APP / 'src/types/settings.ts').read_text()
        projection = settings.split('sftp?: Pick<', 1)[1].split('>;', 1)[0]
        self.assertEqual(set(re.findall(r"'(\w+)'", projection)), {
            'enabled', 'syncProgress', 'syncNotes', 'syncBooks', 'syncFonts',
            'fullSync', 'strategy', 'deviceId', 'lastSyncedAt', 'providerSelectedAt'})
        # The ordinary secure-item API is readable from the webview.
        # Do not use this API as an SSH private-key handle.
        self.assertIn('allow-get-secure-item', (BRIDGE / 'permissions/default.toml').read_text())
        self.assertIn('plugin:native-bridge|get_secure_item', (APP / 'src/utils/bridge.ts').read_text())
