"""Executable design constraints only. Neither platform keystore runs here."""
from dataclasses import dataclass, replace
import json
import secrets
import unittest

from test_transfer import key


@dataclass(frozen=True)
class Scope:
    library: str
    role: str
    host: str
    port: int
    user: str
    fingerprint: str


class DeviceFixture:
    """One ephemeral native-side model. No WebView command to sign arbitrary bytes."""

    def __init__(self):
        self._bindings = {}
        self.locked = False

    def select(self, approved, generated):
        # Simulates local picker + independently verified pin, never an IPC input.
        self.revoke(approved.library, approved.role)
        handle = secrets.token_hex(16)
        self._bindings[handle] = (approved, generated)
        return handle

    def revoke(self, library, role):
        self._bindings = {h: entry for h, entry in self._bindings.items()
                          if (entry[0].library, entry[0].role) != (library, role)}

    def authenticate(self, handle, observed, challenge, server_public_key):
        # All except handle come from the simulated trusted transport.
        binding = self._bindings.get(handle)
        if self.locked or not binding or observed != binding[0]:
            raise PermissionError('Local identity unavailable')
        # Local proof of possession. This is not SSH wire encoding.
        payload = b'read-on-test\0' + challenge
        signature = binding[1].sign(payload, b'ssh-ed25519')
        return server_public_key.verify(payload, signature)

    def portable_settings(self):
        return [{'library': s.library, 'role': s.role, 'host': s.host,
                 'port': s.port, 'user': s.user} for s, _ in self._bindings.values()]


class SignerContract(unittest.TestCase):
    def setUp(self):
        self.device = DeviceFixture()
        self.jump = Scope('test', 'jump', 'jump.invalid', 22, 'relay',
                          key().get_fingerprint('sha256'))
        self.target = Scope('test', 'target', 'target.invalid', 2222, 'reader',
                            key().get_fingerprint('sha256'))
        self.keys = [key(), key()]
        self.handles = [self.device.select(scope, private)
                        for scope, private in zip((self.jump, self.target), self.keys)]

    def attempt(self, device, handle, observed, index=1):
        return device.authenticate(handle, observed, secrets.token_bytes(32),
                                   self.keys[index].convert_to_public())

    def test_bound_to_both_endpoint_and_verified_pin(self):
        for i, scope in enumerate((self.jump, self.target)):
            handle = self.handles[i]
            self.assertTrue(self.attempt(self.device, handle, scope, i))
            self.assertFalse(self.attempt(self.device, handle, scope, 1 - i))
            other = (self.target, self.jump)[i]
            for field in vars(scope):
                wrong = 'other' if field == 'library' else getattr(other, field)
                with self.subTest(role=scope.role, field=field), self.assertRaises(PermissionError):
                    self.attempt(self.device, handle, replace(scope, **{field: wrong}), i)

    def test_lock_rebind_and_revoke(self):
        handle = self.handles[1]
        self.device.locked = True
        with self.assertRaises(PermissionError):
            self.attempt(self.device, handle, self.target)
        self.device.locked = False
        self.keys[1] = key()
        replacement = self.device.select(self.target, self.keys[1])
        with self.assertRaises(PermissionError):
            self.attempt(self.device, handle, self.target)
        self.assertTrue(self.attempt(self.device, replacement, self.target))
        self.device.revoke('test', 'target')
        with self.assertRaises(PermissionError):
            self.attempt(self.device, replacement, self.target)
        self.assertTrue(self.attempt(self.device, self.handles[0], self.jump, 0))

    def test_portable_projection_and_restored_handle(self):
        portable = json.loads(json.dumps(self.device.portable_settings()))
        self.assertEqual(len(portable), 2)
        other_device = DeviceFixture()
        for i, scope in enumerate((self.jump, self.target)):
            self.assertEqual(portable[i], {k: vars(scope)[k] for k in
                                           ('library', 'role', 'host', 'port', 'user')})
            with self.assertRaises(PermissionError) as err:
                self.attempt(other_device, self.handles[i], scope, i)
            self.assertEqual(str(err.exception), 'Local identity unavailable')
