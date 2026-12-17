"""Loopback product contract only. No provider activation or application imports."""
from dataclasses import dataclass, field
import unittest
import uuid

import asyncssh

import test_transfer
from test_boundaries import read
from test_recovery import ROOT, append, decode, frame, head


@dataclass(frozen=True)
class IndexStatus:
    verified: bool = False
    enabled: bool = field(default=False, init=False)
    tip: str | None = None
    books: frozenset[str] = frozenset()


async def inspect_index(client, trusted_checkpoint=None):
    # Host authentication alone says nothing about library history. Only a
    # previously trusted local checkpoint can be used, never the observed tip.
    if not trusted_checkpoint or trusted_checkpoint == ROOT:
        return IndexStatus()
    tip, books = await head(client, checkpoint=trusted_checkpoint)
    return IndexStatus(True, tip, frozenset(books))


async def retry_add(client, checkpoint, book, *, interrupt=None):
    # Test-only explicit attempt. No background scheduling or enable switch.
    current = await inspect_index(client, checkpoint)
    if not current.verified:
        raise PermissionError('Trusted library checkpoint required')
    if book in current.books:
        return current
    raw = frame(current.tip, current.books | {book})
    expected, _ = decode(current.tip, raw)
    temp = uuid.uuid4().hex + '.part'
    async with client.open(temp, 'xb') as stream:
        split = len(raw) // 2
        await stream.write(raw[:split])
        if interrupt:
            interrupt()
        await stream.write(raw[split:])
    if await read(client, temp) != raw:
        raise ValueError('Incomplete staging file')
    # Ordinary no-replace rename on this fixture only. A stale writer must
    # propagate failure and retry from a new, verified read, never overwrite.
    await client.rename(temp, current.tip + '.next')
    return await inspect_index(client, expected)


class IndexResume(unittest.IsolatedAsyncioTestCase):
    asyncSetUp = test_transfer.Probe.asyncSetUp
    approve = test_transfer.Probe.approve
    session = test_transfer.Probe.session

    async def test_first_connection_never_auto_trusts_or_enables(self):
        await self.approve()
        async with self.session() as (client, _):
            for has_index in (False, True):
                if has_index:
                    checkpoint, _ = await append(client, ROOT, ['A'])
                before = set(self.remote.iterdir())
                for absent in (None, '', ROOT):
                    with self.subTest(existing=has_index, checkpoint=absent):
                        status = await inspect_index(client, absent)
                        self.assertFalse(status.verified)
                        self.assertFalse(status.enabled)
                        self.assertIsNone(status.tip)
                        with self.assertRaises(PermissionError):
                            await retry_add(client, absent, 'B')
                        self.assertEqual(set(self.remote.iterdir()), before)
            with self.assertRaisesRegex(ValueError, 'checkpoint'):
                await retry_add(client, '0' * 64, 'B')
            self.assertEqual(set(self.remote.iterdir()), before)
            verified = await inspect_index(client, checkpoint)
            self.assertTrue(verified.verified)
            self.assertFalse(verified.enabled)
            self.assertEqual(verified.books, {'A'})
        async with self.session() as (new_device, _):
            self.assertEqual(await inspect_index(new_device), IndexStatus())

    async def test_interrupted_stage_preserves_last_index_and_retry_converges(self):
        await self.approve()
        async with self.session() as (writer, conn), self.session() as (peer, _):
            checkpoint, _ = await append(writer, ROOT, ['A'])
            original = await read(peer, ROOT + '.next')
            before = await inspect_index(peer, checkpoint)
            with self.assertRaises((asyncssh.Error, ConnectionError)):
                await retry_add(writer, checkpoint, 'B', interrupt=conn.abort)
            self.assertEqual(await inspect_index(peer, checkpoint), before)
            self.assertEqual(await read(peer, ROOT + '.next'), original)
            self.assertFalse((self.remote / (checkpoint + '.next')).exists())
            partial, = self.remote.glob('*.part')
            pending = frame(checkpoint, ['A', 'B'])
            self.assertEqual(partial.read_bytes(), pending[:len(pending) // 2])
            # A peer is free to progress while the interrupted device is offline.
            advanced = await retry_add(peer, checkpoint, 'C')
            self.assertEqual(advanced.books, {'A', 'C'})
        async with self.session() as (retry, _), self.session() as (reader, _):
            recovered = await retry_add(retry, checkpoint, 'B')
            self.assertEqual(recovered.books, {'A', 'B', 'C'})
            self.assertEqual(await inspect_index(reader, advanced.tip), recovered)
            self.assertEqual(await retry_add(retry, checkpoint, 'B'), recovered)
            self.assertEqual(len(list(self.remote.glob('*.next'))), 3)
            final = await retry_add(reader, recovered.tip, 'D')
            self.assertEqual(final.books, {'A', 'B', 'C', 'D'})
            self.assertEqual(await inspect_index(retry, recovered.tip), final)
            self.assertEqual(await read(reader, ROOT + '.next'), original)
