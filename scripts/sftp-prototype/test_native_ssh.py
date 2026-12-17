"""Run only with the explicit native test executable, generated endpoints and keys."""
import asyncio
import base64
import os
import unittest

import asyncssh

from test_transfer import Server, LOCAL


class NativeSSH(unittest.IsolatedAsyncioTestCase):
    async def test_authenticate_each_hop_and_reconnect(self):
        import tempfile
        from pathlib import Path
        with tempfile.TemporaryDirectory() as tmp:
            child = await asyncio.create_subprocess_exec(
                os.environ['READ_ON_SSH_PROBE'], stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, env={})
            try:
                async with asyncio.timeout(90):
                    await self.run_transfer(child, Path(tmp))
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()

    async def run_transfer(self, child, directory):
        clients = [asyncssh.import_public_key(await child.stdout.readline()) for _ in range(2)]
        self.assertNotEqual(*clients)
        hosts = [asyncssh.generate_private_key('ssh-ed25519') for _ in range(2)]
        cuts = set()

        class InterruptOnce(asyncssh.SFTPServer):
            def __init__(self, channel):
                super().__init__(channel, chroot=bytes(directory))

            def write(self, file_obj, offset, data):
                written = super().write(file_obj, offset, data)
                if offset >= 65536 and 'upload' not in cuts:
                    cuts.add('upload')
                    self.connection.abort()
                return written

            def read(self, file_obj, offset, size):
                data = super().read(file_obj, offset, size)
                if offset >= 65536 and 'download' not in cuts:
                    cuts.add('download')
                    self.connection.abort()
                return data

        target = await asyncssh.listen(
            LOCAL, 0, server_host_keys=[hosts[1]],
            server_factory=lambda: Server('reader', clients[1]),
            sftp_factory=InterruptOnce)
        self.addCleanup(target.close)
        jump = await asyncssh.listen(
            LOCAL, 0, server_host_keys=[hosts[0]],
            server_factory=lambda: Server('forward', clients[0], (LOCAL, target.get_port())))
        self.addCleanup(jump.close)
        digests = [base64.b64decode(k.get_fingerprint('sha256').split(':')[1] + '=').hex()
                   for k in hosts]
        for value in (jump.get_port(), target.get_port(), *digests):
            child.stdin.write(f'{value}\n'.encode())
        await child.stdin.drain()
        self.assertEqual(await child.stdout.readline(), b'staged\n')
        partial = directory / ('c'*64 + '.part')
        self.assertTrue(0 < partial.stat().st_size < 1048593)
        self.assertFalse(partial.with_suffix('.bin').exists())
        part = directory / ('b'*64 + '.part')
        self.assertEqual(part.read_bytes(), bytes([71])*1048593)
        part.rename(part.with_suffix('.bin'))
        child.stdin.write(b'published\n')
        await child.stdin.drain()
        self.assertEqual(await child.stdout.readline(), b'verified\n')
        self.assertEqual(await child.wait(), 0)
        self.assertEqual(cuts, {'upload', 'download'})
