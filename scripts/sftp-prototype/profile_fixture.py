"""Controlled profile test. No user paths or credentials, fixed loopback only."""
import asyncio
import base64
import hashlib
import os
from pathlib import Path
import sys
import tempfile

import asyncssh

from test_transfer import LOCAL, Server

INDEX = b'{"schemaVersion":1,"updatedAt":17,"books":[{"hash":"sample","updatedAt":17}]}'


async def exercise(proc, directory):
    public = [asyncssh.import_public_key(await proc.stdout.readline()) for _ in range(2)]
    hosts = [asyncssh.generate_private_key('ssh-ed25519') for _ in range(2)]
    digest = hashlib.sha256(INDEX).hexdigest()
    (directory / (digest + '.bin')).write_bytes(INDEX)
    closed = asyncio.Event()
    requested = asyncio.Event()

    active = ('cancel', 'switch-active', 'revoke-active')

    class Relay(Server):
        def connection_lost(self, exc):
            closed.set()

    class Shelf(asyncssh.SFTPServer):
        async def read(self, file_obj, offset, size):
            requested.set()
            if op in active:
                await closed.wait()
                return b''
            return super().read(file_obj, offset, size)

    async with asyncssh.listen(
            LOCAL, 0, server_host_keys=[hosts[1]],
            server_factory=lambda: Server('reader', public[1]),
            sftp_factory=lambda ch: Shelf(ch, chroot=bytes(directory))) as target, asyncssh.listen(
            LOCAL, 0, server_host_keys=[hosts[0]],
            server_factory=lambda: Relay('forward', public[0], (LOCAL, target.get_port()))) as relay:
        pins = [base64.b64decode(h.get_fingerprint('sha256').split(':')[1] + '=').hex()
                for h in hosts]
        for value in [relay.get_port(), target.get_port(), *pins, digest, len(INDEX)]:
            proc.stdin.write(f'{value}\n'.encode())
        await proc.stdin.drain()
        assert await proc.stdout.readline() == b'ready\n'
        print('ready', flush=True)
        op = await asyncio.to_thread(sys.stdin.readline)
        op = op.strip()
        assert op in ('read', 'switch', 'revoke', 'close', *active)
        proc.stdin.write(('read' if op in active else op).encode() + b'\n')
        await proc.stdin.drain()
        if op != 'close':
            if op in active:
                await requested.wait()
                print('pending', flush=True)
            else:
                result = await proc.stdout.readline()
                assert result.strip() == (INDEX if op == 'read' else b'refused')
                print(result.decode().strip(), flush=True)
            assert (await asyncio.to_thread(sys.stdin.readline)).strip() == 'close'
            proc.stdin.write((op if op.endswith('-active') else 'close').encode() + b'\n')
            await proc.stdin.drain()
            if op in active:
                assert await proc.stdout.readline() == b'refused\n'
            assert await proc.stdout.readline() == b'closed\n'
            if op in ('read', *active):
                await closed.wait()
            else:
                assert not requested.is_set()
        assert await proc.wait() == 0
        print('closed', flush=True)


async def main():
    with tempfile.TemporaryDirectory() as tmp:
        child = await asyncio.create_subprocess_exec(
            os.environ['READ_ON_SSH_PROBE'], 'profile', stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, env={})
        try:
            await asyncio.wait_for(exercise(child, Path(tmp)), 60)
        finally:
            if child.returncode is None:
                child.kill()
                await child.wait()


if __name__ == '__main__':
    asyncio.run(main())
