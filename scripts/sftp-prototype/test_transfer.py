import asyncio
import hashlib
import tempfile
import unittest
from pathlib import Path

import asyncssh

from transfer import CHUNK, Pins, connect, download, object_name, parse_route, upload

LOCAL = '127.0.0.1'


def key():
    return asyncssh.generate_private_key('ssh-ed25519')


class Server(asyncssh.SSHServer):
    def __init__(self, user, pub, forward=None):
        self.user, self.pub, self.forward = user, pub, forward

    def public_key_auth_supported(self):
        return True

    def validate_public_key(self, username, key):
        return username == self.user and key == self.pub

    def connection_requested(self, host, port, orig_host, orig_port):
        return (host, port) == self.forward


class Probe(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.remote = self.root / 'remote'
        self.remote.mkdir()
        self.host_keys = [key(), key()]
        clients = [key(), key()]
        target = await asyncssh.listen(LOCAL, 0, server_host_keys=[self.host_keys[1]],
            server_factory=lambda: Server('reader', clients[1].convert_to_public()),
            sftp_factory=lambda channel: asyncssh.SFTPServer(channel, chroot=bytes(self.remote)))
        self.addCleanup(target.close)
        jump = await asyncssh.listen(LOCAL, 0, server_host_keys=[self.host_keys[0]],
            server_factory=lambda: Server('relay', clients[0].convert_to_public(),
                                           (LOCAL, target.get_port())))
        self.addCleanup(jump.close)
        self.config = f"""
Host relay
  HostName {LOCAL}
  Port {jump.get_port()}
  User relay
  IdentityFile "generated key A"
  IdentitiesOnly yes
Host shelf
  HostName={LOCAL}
  User reader
  Port {target.get_port()}
  IdentityFile generated-B
  IdentitiesOnly no
  ProxyJump relay
"""
        self.route = parse_route(self.config, 'shelf')
        self.selected = dict(zip(self.route, clients))
        self.pins = Pins()
        self.expected = [k.get_fingerprint('sha256') for k in self.host_keys]
        self.source = self.root / 'sample'
        digest = hashlib.sha256()
        with self.source.open('wb') as out:
            for i in range(129):
                block = bytes([i]) * (CHUNK - 3)
                digest.update(block)
                out.write(block)
        self.digest = digest.hexdigest()

    async def approve(self):
        # Each unpinned hop must fail first. The expected fingerprints
        # come from the fixture host keys, independently of the handshake.
        for endpoint, fp in zip(self.route, self.expected):
            with self.assertRaises(asyncssh.HostKeyNotVerifiable):
                async with self.session():
                    self.fail()
            self.assertEqual(self.pins.presented[endpoint], fp)
            self.pins.approve(endpoint, fp)

    def session(self):
        return connect(self.route, self.selected, self.pins)

    async def test_import(self):
        jump, dest = self.route
        self.assertTrue(jump.identities_only)
        self.assertFalse(dest.identities_only)
        self.assertEqual(jump.identity, 'generated key A')
        for directive in ['ProxyCommand forbidden','Include bad', 'Port 0','Host *']:
            with self.assertRaises(ValueError):
                parse_route(self.config + directive, 'shelf')
        for jump in ['relay,relay', 'missing', 'shelf']:
            with self.assertRaises(ValueError):
                parse_route(self.config.replace('ProxyJump relay', 'ProxyJump ' + jump), 'shelf')

    async def test_jump_override_and_windows_picker_hint(self):
        text = self.config.replace('ProxyJump relay', 'ProxyJump demo@relay:2244')
        hint = r'C:\Fixture Files\key'
        jump, target = parse_route(text.replace('generated-B', f'"{hint}"'), 'shelf')
        self.assertEqual((jump.user, jump.port), ('demo', 2244))
        self.assertEqual(target.identity, hint)
        self.selected[self.route[0]] = hint
        with self.assertRaises(ValueError):
            async with self.session():
                self.fail()

    async def test_unknown_and_changed_either_hop(self):
        with self.assertRaises(ValueError):
            self.pins.approve(self.route[0], self.expected[0])
        await self.approve()
        for i in range(2):
            endpoint = self.route[i]
            # A stored pin belongs to the old host key on this hop.
            stale = key()
            self.pins.matches(endpoint, stale)
            self.pins.approve(endpoint, stale.get_fingerprint('sha256'))
            with self.assertRaises(asyncssh.HostKeyNotVerifiable):
                async with self.session():
                    self.fail()
            self.assertEqual(self.pins.presented[endpoint], self.expected[i])
            with self.assertRaises(ValueError):
                self.pins.approve(endpoint, self.expected[1 - i])
            with self.assertRaises(asyncssh.HostKeyNotVerifiable):
                async with self.session():
                    self.fail()
            self.pins.approve(endpoint, self.expected[i])
            async with self.session() as (sftp, _):
                self.assertTrue(await sftp.stat('.'))

    async def test_requires_selected_key_and_allows_rebinding(self):
        await self.approve()
        target = self.route[1]
        original = self.selected.pop(target)
        with self.assertRaises(ValueError):
            async with self.session():
                self.fail()
        self.selected[target] = key()
        with self.assertRaises(asyncssh.PermissionDenied):
            async with self.session():
                self.fail()
        self.selected[target] = original
        async with self.session() as (sftp, _):
            self.assertTrue(await sftp.stat('.'))

    async def test_disconnect_and_retry_both_directions(self):
        await self.approve()
        dest = self.root / 'download'
        dest.write_bytes(b'keep')
        async with self.session() as (sftp, conn):
            with self.assertRaises(asyncssh.Error):
                await upload(sftp, self.source, self.digest, conn.abort)
        self.assertFalse((self.remote / object_name(self.digest)).exists())
        async with self.session() as (sftp, conn):
            await upload(sftp, self.source, self.digest)
            with self.assertRaises(asyncssh.Error):
                await download(sftp, self.digest, dest, conn.abort)
        self.assertEqual(dest.read_bytes(), b'keep')
        async with self.session() as (sftp, _):
            with self.assertRaises(FileExistsError):
                await download(sftp, self.digest, dest)
            dest.unlink()
            await download(sftp, self.digest, dest)
        with dest.open('rb') as src:
            self.assertEqual(hashlib.file_digest(src,'sha256').hexdigest(), self.digest)

    async def test_collision_and_truncated_remote(self):
        await self.approve()
        async with self.session() as (sftp, _), self.session() as (other, _):
            results = await asyncio.gather(upload(sftp, self.source, self.digest),
                                           upload(other, self.source, self.digest),
                                           return_exceptions=True)
            self.assertEqual(results.count(None), 1, results)
            self.assertTrue(any(isinstance(r, asyncssh.SFTPError) for r in results))
            (self.remote / object_name(self.digest)).write_bytes(b'partial')
            with self.assertRaises(ValueError):
                await download(sftp, self.digest, self.root / 'download')
            self.assertFalse((self.root / 'download').exists())

    async def test_direct_and_changed_source(self):
        self.route = self.route[-1:]
        self.expected = self.expected[-1:]
        await self.approve()
        async with self.session() as (sftp, _):
            with self.assertRaises(ValueError):
                await upload(sftp, self.source, 'library.json')
            with self.assertRaises(ValueError):
                await upload(sftp, self.source, '0' * 64)
            self.assertEqual(list(self.remote.iterdir()), [])
            await upload(sftp, self.source, self.digest)
            with (self.remote / object_name(self.digest)).open('rb') as src:
                self.assertEqual(hashlib.file_digest(src, 'sha256').hexdigest(), self.digest)

    async def test_no_host_or_command_escape(self):
        for directive in ('ProxyCommand ignored', 'LocalCommand ignored', 'Include ignored',
                          'Match all', 'ForwardAgent yes'):
            with self.assertRaises(ValueError):
                parse_route(self.config + directive, 'shelf')
        self.route = parse_route(self.config.replace(LOCAL, 'example.invalid'), 'shelf')
        with self.assertRaisesRegex(ValueError, 'Loopback'):
            async with self.session():
                self.fail()
