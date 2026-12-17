"""Rust SFTPv3 channel over the generated relay. No application credentials."""
import asyncio
import os
import unittest
import asyncssh
import test_transfer


class NativeStream(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = test_transfer.Probe.asyncSetUp
    approve = test_transfer.Probe.approve
    session = test_transfer.Probe.session

    async def drive(self, mode, cut=False):
        async with self.session() as (_, conn):
            remote = await conn.create_process(subsystem='sftp', encoding=None)
            child = await asyncio.create_subprocess_exec(
                os.environ['READ_ON_NATIVE_PROBE'], mode, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)

            async def pump(source, dest, interrupt):
                count = 0
                try:
                    while block := await source.read(8192):
                        dest.write(block)
                        await dest.drain()
                        count += len(block)
                        if interrupt and count > 100000:
                            conn.abort()
                            break
                except (asyncssh.Error, ConnectionError):
                    if not cut:
                        raise
                finally:
                    dest.close()

            try:
                await asyncio.wait_for(asyncio.gather(
                    pump(child.stdout, remote.stdin, cut and mode == 'upload'),
                    pump(remote.stdout, child.stdin, cut and mode == 'download'),
                    child.wait()), 10)
                return child.returncode
            finally:
                if child.returncode is None:
                    child.kill()
                    await child.wait()

    async def test_exclusive_upload_and_download(self):
        await self.approve()
        part = self.remote / ('a'*64 + '.part')
        self.assertEqual(await self.drive('upload'), 0)
        self.assertNotEqual(await self.drive('upload'), 0)
        self.assertEqual(part.read_bytes(), bytes([37])*1048593)
        part.rename(part.with_suffix('.bin'))
        self.assertNotEqual(await self.drive('download', True), 0)
        self.assertEqual(await self.drive('download'), 0)

    async def test_interrupted_stage_is_not_published(self):
        await self.approve()
        self.assertNotEqual(await self.drive('upload', True), 0)
        self.assertFalse(list(self.remote.glob('*.bin')))
        self.assertLess(next(self.remote.glob('*.part')).stat().st_size, 1048593)
