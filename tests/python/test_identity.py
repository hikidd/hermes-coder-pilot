"""Hermes 网页认证与 profile 解析的契约测试。"""
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest import mock

from fastapi import HTTPException
from support import Host, bridge, identity


class IdentityTests(unittest.TestCase):
    def setUp(self):
        self.host = self.enterContext(Host())
        self.request = SimpleNamespace(state=SimpleNamespace())

    def assert_scope_error(self, code):
        with self.assertRaises(bridge.BridgeError) as error:
            identity.http_scope(self.request)
        self.assertEqual(error.exception.code, code)

    def test_http_keeps_host_token_and_owner_checks(self):
        scope = identity.http_scope(self.request)
        self.assertEqual(scope, bridge.Scope(self.host.home, 'default', self.host.owner))
        self.request.state.user_id = 'a-different-web-login'
        self.request.state.hosted_http_authenticated = True
        self.host.isolation = 'host'
        self.assertEqual(identity.http_scope(self.request), scope)
        with mock.patch.object(self.host, 'authorized', False), self.assertRaises(HTTPException):
            identity.http_scope(self.request)
        with mock.patch.object(self.host, 'owner', ''):
            self.assert_scope_error('owner_required')

    def test_allowed_profiles_have_independent_contexts(self):
        scopes = set()
        for name in ('default', 'coder-manager', 'ops', 'researcher'):
            for home in (self.host.launch, self.host.launch / 'profiles' / name):
                with self.subTest(name=name, home=home):
                    self.host.home, self.host.profile = home, name
                    scope = identity.http_scope(self.request)
                    self.assertEqual(scope, bridge.Scope(home, name, self.host.owner))
                    self.assertNotIn(scope.context, scopes)
                    scopes.add(scope.context)

    def test_invalid_host_profile_names_and_paths_fail(self):
        launch = self.host.launch
        for home, profile in ((launch, ''), (launch, None), (launch, []),
                              (launch.parent / 'external', 'ops'), (launch / 'ops', 'ops'),
                              (launch / 'profiles' / 'ops' / 'nested', 'ops'),
                              (launch / 'profiles' / 'ops', 'default')):
            with self.subTest(home=home, profile=profile):
                self.host.home, self.host.profile = home, profile
                self.assert_scope_error('profile_unsupported')

    def test_profile_symlink_cannot_escape_allowed_root(self):
        with TemporaryDirectory(prefix='hermes-profile-route-') as directory:
            root = Path(directory)
            launch, external = root / 'launch', root / 'external'
            (launch / 'profiles').mkdir(parents=True)
            external.mkdir()
            link = launch / 'profiles' / 'ops'
            link.symlink_to(external, target_is_directory=True)
            self.host.launch, self.host.home, self.host.profile = launch, link, 'ops'
            self.assert_scope_error('profile_unsupported')
