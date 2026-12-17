"""Two independent native clients, one disposable library; no external endpoints."""
import asyncio
import base64
import hashlib
import json
import os
from pathlib import Path
import sys
import tempfile
import asyncssh
from test_transfer import LOCAL, Server

BASE = b'{"schemaVersion":1,"updatedAt":1,"books":[]}'


async def exercise(clients, root):
    checkpoint = hashlib.sha256(BASE).hexdigest()
    (root / (checkpoint + '.bin')).write_bytes(BASE)
    keys = []
    for child in clients:
        keys.append([asyncssh.import_public_key(await child.stdout.readline()) for _ in range(2)])
    hosts = [asyncssh.generate_private_key('ssh-ed25519') for _ in range(2)]
    interrupted = False
    contenders = 0
    barrier = asyncio.Event()

    class Account(Server):
        def validate_public_key(self, username, key):
            return username == self.user and key in self.pub

    class Shelf(asyncssh.SFTPServer):
        def write(self, file_obj, offset, data):
            nonlocal interrupted
            if not interrupted:
                interrupted = True
                size = super().write(file_obj, offset, data[:len(data)//2])
                self.connection.abort()
                return size
            return super().write(file_obj, offset, data)

        async def link(self, oldpath, newpath):
            nonlocal contenders
            if contenders < 2:
                contenders += 1
                if contenders == 2:
                    barrier.set()
                await asyncio.wait_for(barrier.wait(), 10)
            return super().link(oldpath, newpath)

    async with asyncssh.listen(
        LOCAL, 0, server_host_keys=[hosts[1]],
        server_factory=lambda: Account('reader', [k[1] for k in keys]),
        sftp_factory=lambda ch: Shelf(ch, chroot=bytes(root))) as target, asyncssh.listen(
        LOCAL, 0, server_host_keys=[hosts[0]],
        server_factory=lambda: Account('forward', [k[0] for k in keys], (LOCAL, target.get_port()))) as relay:
        for child in clients:
            pins = [base64.b64decode(k.get_fingerprint('sha256').split(':')[1]+'=').hex() for k in hosts]
            for value in [relay.get_port(), target.get_port(), *pins, checkpoint, len(BASE)]:
                child.stdin.write(f'{value}\n'.encode())
            await child.stdin.drain()
            assert await child.stdout.readline() == b'ready\n'

        async def request(seq, device, action, *args):
            child = clients[device]
            assert action in ('read', 'commit')
            child.stdin.write((action+'\n').encode())
            if action == 'commit':
                parent, body = args
                assert json.loads(body)['schemaVersion'] == 1
                child.stdin.write(f'{parent}\n{body}\n'.encode())
            await child.stdin.drain()
            reply = (await child.stdout.readline()).decode().strip()
            if action == 'read':
                revision, body = reply.split(' ', 1)
                reply = dict(revision=revision, body=body)
            elif reply == 'failed':
                assert interrupted and not list(root.glob('*.next'))
                assert (root / (checkpoint + '.bin')).read_bytes() == BASE
            print(json.dumps([seq, reply]), flush=True)

        if sys.argv[1:] == ['--sample']:
            async def sample(i, op):
                child = clients[i]
                child.stdin.write((op + '\n').encode())
                await child.stdin.drain()
                return (await child.stdout.readline()).strip()
            assert await sample(0, 'windows') == b'failed'
            assert await sample(1, 'inspect') == BASE
            await asyncio.gather(sample(0, 'windows'), sample(1, 'android'))
            for i in range(2):
                seen = json.loads(await sample(i, 'inspect'))
                assert [row['hash'] for row in seen['books']] == ['windows', 'android']
            assert await sample(0, 'windows') == await sample(1, 'android')
        else:
            async with asyncio.TaskGroup() as group:
                while line := await asyncio.to_thread(sys.stdin.readline):
                    group.create_task(request(*json.loads(line)))
        assert contenders == 2 and len(list(root.glob('*.next'))) == 2
        assert interrupted and len(list(root.glob('*.part'))) == 1


async def main():
    children = []
    with tempfile.TemporaryDirectory() as tmp:
        try:
            for _ in range(2):
                children.append(await asyncio.create_subprocess_exec(
                    os.environ['READ_ON_SSH_PROBE'], 'trial', stdin=asyncio.subprocess.PIPE,
                    stdout=asyncio.subprocess.PIPE, env={}))
            await asyncio.wait_for(exercise(children, Path(tmp)), 90)
        finally:
            for child in children:
                child.stdin.close()
                await child.wait()


if __name__ == '__main__':
    asyncio.run(main())
