"""Line protocol for the engine integration tests. Generated loopback data only."""
import asyncio
import json
import hashlib
import sys

import asyncssh

from test_boundaries import digest, read, stage
from test_transfer import Probe
from transfer import upload, download, object_name


async def latest(client, path):
    parent = digest(path.encode())
    snapshot = None
    for _ in range(32):
        try:
            raw = await read(client, parent + '.next')
        except asyncssh.SFTPNoSuchFile:
            return snapshot, parent
        record = json.loads(raw)
        if record['parent'] != parent or record['path'] != path:
            raise ValueError('Invalid test history')
        parent = digest(raw)
        snapshot = dict(body=record['body'], revision=parent)
    raise ValueError('Test depth exceeded')


async def process(probe, client, command):
    op, path, *args = command
    if op == 'read':
        return (await latest(client, path))[0]
    if op == 'commit':
        body, expected = args
        current, parent = await latest(client, path)
        if expected != (current and current['revision']):
            return 'conflict'
        raw = json.dumps(dict(parent=parent, path=path, body=body)).encode()
        temp = await stage(client, raw)
        if await read(client, temp) != raw:
            raise ValueError('Incomplete test transfer')
        try:
            await client.rename(temp, parent + '.next')
        except asyncssh.SFTPError:
            if await client.exists(parent + '.next'):
                return 'conflict'
            raise
        return 'ok'
    # No filesystem paths from stdin. Both ends are bound to generated data.
    if op in ('cut-upload', 'cut-download'):
        previous = probe.root / 'previous'
        previous.write_bytes(b'complete')
        async with probe.session() as (interrupted, conn):
            try:
                if op == 'cut-upload':
                    await upload(interrupted, probe.source, probe.digest, conn.abort)
                else:
                    await download(interrupted, probe.digest, previous, conn.abort)
            except asyncssh.Error:
                if op == 'cut-upload' and await client.exists(object_name(probe.digest)):
                    raise ValueError('Early publication')
                if previous.read_bytes() != b'complete':
                    raise ValueError('Lost local file')
                return 'interrupted'
        raise ValueError('Expected a disconnect')
    if op == 'upload':
        await upload(client, probe.source, probe.digest)
        await client.rename(object_name(probe.digest), digest(path.encode()) + '.part')
        return 'ok'
    if op == 'publish':
        staged = digest(path.encode()) + '.part'
        if (await client.stat(staged)).size != args[0]:
            raise ValueError('Size mismatch')
        await client.rename(staged, object_name(probe.digest))
        return 'ok'
    if op == 'download':
        out = probe.root / 'output'
        await download(client, probe.digest, out)
        with out.open('rb') as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() != probe.digest:
                raise ValueError('Test digest mismatch')
        return 'ok'
    if op == 'stat':
        name = digest(path.encode()) + '.part' if path.endswith('.part') else object_name(probe.digest)
        try:
            return (await client.stat(name)).size
        except asyncssh.SFTPNoSuchFile:
            return None
    raise ValueError('Unknown test operation')


async def main():
    probe = Probe()
    try:
        await probe.asyncSetUp()
        await probe.approve()
        async with probe.session() as (a, _), probe.session() as (b, _):
            while line := await asyncio.to_thread(sys.stdin.readline):
                device, *command = json.loads(line)
                result = await process(probe, (a, b)[device], command)
                print(json.dumps(result), flush=True)
    finally:
        probe.doCleanups()


if __name__ == '__main__':
    asyncio.run(main())
