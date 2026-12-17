"""Loopback-only protocol probe. No app data, SSH files or system agent."""
import hashlib
import os
import re
import shlex
import tempfile
import uuid
from contextlib import AsyncExitStack, asynccontextmanager
from dataclasses import dataclass, replace
from pathlib import Path

import asyncssh

CHUNK = 64 * 1024


@dataclass(frozen=True)
class Endpoint:
    alias: str
    host: str
    port: int
    user: str
    identity: str
    identities_only: bool


def parse_route(config: str, alias: str) -> tuple[Endpoint, ...]:
    """Import exact Host stanzas only. IdentityFile is an opaque picker hint."""
    hosts = {}
    section = None
    for line in config.splitlines():
        lexer = shlex.shlex(re.sub(r'^\s*(\w+)\s*=\s*', r'\1 ', line), posix=True)
        lexer.whitespace_split = True
        lexer.escape = ''  # preserve Windows IdentityFile separators
        tokens = list(lexer)
        if not tokens:
            continue
        name, *values = tokens
        name = name.lower()
        if len(values) != 1 or not values[0]:
            raise ValueError('Expected one value')
        value = values[0]
        if name == 'host':
            if not re.fullmatch(r'[\w.-]+', value) or value.lower() in hosts:
                raise ValueError('Expected a unique exact Host')
            section = hosts[value.lower()] = {}
        elif (name not in {'hostname', 'port', 'user', 'identityfile', 'identitiesonly',
                           'proxyjump'} or section is None or name in section):
            raise ValueError('Unsupported or duplicate SSH directive')
        else:
            section[name] = value

    def resolve(label, is_jump=False):
        label = label.lower()
        if label not in hosts:
            raise ValueError('Unknown alias')
        data = hosts[label]
        host = data.get('hostname', label)
        port = int(data.get('port', '22'))
        only = data.get('identitiesonly', 'no').lower()
        user = data.get('user')
        if not user or not 1 <= port <= 65535 or only not in ('yes', 'no'):
            raise ValueError('Invalid endpoint')
        endpoint = Endpoint(label, host, port, user, data.get('identityfile', ''), only == 'yes')
        jump = data.get('proxyjump', 'none')
        if jump.lower() == 'none':
            return (endpoint,)
        if is_jump:
            raise ValueError('Only one jump allowed')
        spec = re.fullmatch(r'(?:(?P<user>[\w.-]+)@)?(?P<alias>[\w.-]+)(?::(?P<port>[0-9]+))?', jump)
        if not spec:
            raise ValueError('Expected one jump alias')
        relay, = resolve(spec['alias'], True)
        port = int(spec['port'] or relay.port)
        if not 1 <= port <= 65535:
            raise ValueError('Invalid jump port')
        return replace(relay, user=spec['user'] or relay.user, port=port), endpoint

    return resolve(alias)


class Pins:
    def __init__(self):
        self._pins = {}
        self.presented = {}

    def approve(self, endpoint, independently_verified):
        presented = self.presented.get(endpoint)
        if not presented or presented != independently_verified or not re.fullmatch(r'SHA256:[A-Za-z0-9+/]{43}', presented):
            raise ValueError('Fingerprint mismatch')
        self._pins[endpoint] = presented

    def matches(self, endpoint, key):
        presented = key.get_fingerprint('sha256')
        self.presented[endpoint] = presented
        return self._pins.get(endpoint) == presented


class PinnedClient(asyncssh.SSHClient):
    def __init__(self, pins, endpoint):
        self.pins = pins
        self.endpoint = endpoint

    def validate_host_public_key(self, host, addr, port, key):
        return self.pins.matches(self.endpoint, key)


@asynccontextmanager
async def connect(route, selected_keys, pins):
    if not 1 <= len(route) <= 2 or any(e.host != '127.0.0.1' for e in route):
        raise ValueError('Loopback probe only')
    # No default keys, SSH config, agent, passwords or command execution.
    async with AsyncExitStack() as stack:
        conn = None
        for endpoint in route:
            key = selected_keys.get(endpoint)
            if not isinstance(key, asyncssh.SSHKey):
                raise ValueError('Select a local key for this endpoint')
            conn = await stack.enter_async_context(asyncssh.connect(
                endpoint.host, endpoint.port, username=endpoint.user, tunnel=conn,
                client_factory=lambda e=endpoint: PinnedClient(pins, e),
                known_hosts=([], [], []), server_host_key_algs=['ssh-ed25519'],
                config=None, agent_path=None, client_keys=[key], preferred_auth='publickey',
                connect_timeout=5, login_timeout=5))
        sftp = await stack.enter_async_context(conn.start_sftp_client())
        yield sftp, conn


def object_name(digest):
    if not re.fullmatch('[0-9a-f]{64}', digest):
        raise ValueError('Immutable objects only')
    return digest + '.bin'


async def upload(sftp, source: Path, digest: str, progress=None):
    name = object_name(digest)
    temp = f'.{uuid.uuid4().hex}.part'
    actual = hashlib.sha256()
    created = False
    try:
        async with sftp.open(temp, 'xb', block_size=CHUNK, max_requests=1) as dest:
            created = True
            with source.open('rb') as src:
                while chunk := src.read(CHUNK):
                    actual.update(chunk)
                    await dest.write(chunk)
                    if progress:
                        progress()
        if actual.hexdigest() != digest:
            raise ValueError('Source changed')
        # Standard v3 rename, NOT posix_rename. Tested only on the fixture.
        await sftp.rename(temp, name)
        created = False
    finally:
        if created:
            try:
                await sftp.remove(temp)
            except (asyncssh.Error, OSError):
                pass  # disconnect leaves an unpublished, uniquely named part


async def download(sftp, digest: str, dest: Path, progress=None):
    actual = hashlib.sha256()
    name = object_name(digest)
    temp = tempfile.NamedTemporaryFile(dir=dest.parent, delete=False)
    tmp = Path(temp.name)
    try:
        with temp as out:
            async with sftp.open(name, 'rb', block_size=CHUNK, max_requests=1) as src:
                while chunk := await src.read(CHUNK):
                    actual.update(chunk)
                    out.write(chunk)
                    if progress:
                        progress()
            out.flush()
            os.fsync(out.fileno())
        if actual.hexdigest() != digest:
            raise ValueError('Incomplete or corrupt transfer')
        os.link(tmp, dest)  # atomic create-only on this local test filesystem
    finally:
        tmp.unlink(missing_ok=True)
