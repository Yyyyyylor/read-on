"""Test-only append protocol. No application or WebDAV provider imports."""
import asyncio
import json
import unittest

import asyncssh

import test_transfer
from test_boundaries import digest, read, revision

ROOT = digest(revision(None, []))
LIMIT = 65536  # Tiny synthetic revisions only.


def frame(parent, books):
    body = revision(parent, books)
    return digest(body).encode() + b'\n' + body


def decode(parent, raw):
    checksum, _, body = raw.partition(b'\n')
    if len(raw) > LIMIT or checksum != digest(body).encode():
        raise ValueError('Invalid frame')
    data = json.loads(body)
    if not isinstance(data, dict) or data.get('parent') != parent:
        raise ValueError('Wrong parent')
    books = data.get('books')
    if (not isinstance(books, list) or not all(isinstance(b, str) and b for b in books)
            or books != sorted(set(books)) or raw != frame(parent, books)):
        raise ValueError('Invalid test index')
    return digest(body), set(books)


async def head(client, root=ROOT, *, checkpoint=None):
    parent, books = root, set()
    seen = checkpoint is None
    for _ in range(32):
        seen = seen or parent == checkpoint
        try:
            stream = await client.open(parent + '.next', 'rb')
        except asyncssh.SFTPNoSuchFile:
            if not seen:
                raise ValueError('Missing confirmed checkpoint')
            return parent, books
        async with stream:
            raw = await stream.read(LIMIT + 1)
        # A damaged slot blocks the chain. Never retry as an empty index.
        parent, books = decode(parent, raw)
    raise ValueError('Probe depth exceeded')


async def append(client, parent, books):
    raw = frame(parent, books)
    new_head = decode(parent, raw)
    # Exclusive create, no rename or overwrite. Failure requires a fresh read.
    async with client.open(parent + '.next', 'xb') as stream:
        await stream.write(raw)
    return new_head


class Recovery(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = test_transfer.Probe.asyncSetUp
    approve = test_transfer.Probe.approve
    session = test_transfer.Probe.session

    async def test_race_rebase_and_lost_ack(self):
        await self.approve()
        async with self.session() as (a, _), self.session() as (b, _):
            base, _ = await append(a, ROOT, {'original'})
            results = await asyncio.gather(
                append(a, base, {'original', 'A'}),
                append(b, base, {'original', 'B'}), return_exceptions=True)
            self.assertEqual(sum(isinstance(r, asyncssh.SFTPError) for r in results), 1)
            winner = await head(b)
            self.assertIn(winner, results)
            self.assertEqual(len(winner[1]), 2)
            # Simulate a lost application acknowledgement by discarding the
            # receipt after the SFTP write and close complete.
            await append(b, winner[0], winner[1] | {'A', 'B'})
        async with self.session() as (retry, _):
            tip, books = await head(retry)
            self.assertEqual(books, {'original', 'A', 'B'})
            with self.assertRaises(asyncssh.SFTPError):
                await append(retry, winner[0], {'stale'})
            self.assertEqual(await head(retry), (tip, books))
            self.assertEqual(len(list(self.remote.glob('*.next'))), 3)

    async def test_disconnect_with_partial_slot_stops_readers_and_writers(self):
        await self.approve()
        async with self.session() as (a, conn), self.session() as (b, _):
            base, _ = await append(a, ROOT, {'original'})
            stream = await a.open(base + '.next', 'xb')
            prefix = frame(base, ['original', 'A'])[:-1]
            await stream.write(prefix)
            with self.assertRaises(ValueError):
                await head(b)
            conn.abort()
        async with self.session() as (retry, _):
            with self.assertRaises(ValueError):
                await head(retry)
            with self.assertRaises(asyncssh.SFTPError):
                await append(retry, base, ['B'])
            self.assertEqual(await read(retry, base + '.next'), prefix)
            self.assertEqual(await read(retry, ROOT + '.next'), frame(ROOT, ['original']))

    async def test_corrupt_or_misbound_slot_is_never_a_missing_index(self):
        await self.approve()
        async with self.session() as (client, _):
            for i, make in enumerate((
                    lambda p: b'', lambda p: frame(ROOT, ['wrong-parent']),
                    lambda p: frame(p, ['A']).replace(b'"A"', b'"B"'),
                    lambda p: frame(p, ['A', 'A']), lambda p: frame(p, [1]),
                    lambda p: frame(p, ['X' * LIMIT]))):
                parent = digest(str(i).encode())
                raw = make(parent)
                async with client.open(parent + '.next', 'xb') as stream:
                    await stream.write(raw)
                with self.subTest(case=i), self.assertRaises(ValueError):
                    await head(client, parent)
                self.assertEqual(await read(client, parent + '.next'), raw)

    async def test_missing_tail_requires_a_trusted_checkpoint(self):
        # A read returning "not found" can also mean a server rollback.
        # A previously confirmed digest lets THIS device detect the loss.
        await self.approve()
        async with self.session() as (client, _):
            base, _ = await append(client, ROOT, ['A'])
            confirmed, _ = await append(client, base, ['A', 'B'])
            # Simulate a rollback in the disposable server fixture.
            tail = self.remote / (base + '.next')
            tail.rename(self.remote / 'hidden-tail')
        async with self.session() as (client, _):
            # Negative control: a fresh device cannot tell the difference.
            self.assertEqual(await head(client), (base, {'A'}))
            with self.assertRaisesRegex(ValueError, 'checkpoint'):
                await head(client, checkpoint=confirmed)
            self.assertFalse(tail.exists())
            (self.remote / 'hidden-tail').rename(tail)
            self.assertEqual(await head(client, checkpoint=confirmed), (confirmed, {'A', 'B'}))
            tip = await append(client, confirmed, ['A', 'B', 'C'])
            self.assertEqual(await head(client, checkpoint=confirmed), tip)
