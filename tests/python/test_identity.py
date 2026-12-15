"""Hermes 身份边界的契约单元测试。"""
import contextvars
import hashlib
import os
from pathlib import Path
import tempfile
import types
import unittest
from unittest import mock

from support import Host, bridge, identity


class IdentityTests(unittest.TestCase):
    def setUp(self):
        self.host = Host().__enter__()
        self.addCleanup(self.host.__exit__, None, None, None)

    def failure(self, code, fn, *args):
        with self.assertRaises(bridge.BridgeError) as error:
            fn(*args)
        self.assertEqual(error.exception.code, code)

    def test_http_owner_profile_and_host_auth_boundaries(self):
        request = types.SimpleNamespace(state=types.SimpleNamespace())
        scope = identity.http_scope(request)
        self.assertEqual((scope.profile, scope.principal), ('default', self.host.owner))
        request.state.user_id = 'a-different-web-login'
        self.assertEqual(scope.context, identity.http_scope(request).context)
        self.host.isolation = 'host'
        self.assertEqual(scope, identity.http_scope(request))
        self.host.isolation = 'in_process'
        request.state.hosted_http_authenticated = True
        with mock.patch.object(self.host.modules['hermes_cli.plugin_isolation'], 'isolation_mode', side_effect=AssertionError('不得读取隔离配置')):
            self.assertEqual(scope, identity.http_scope(request))
        # host 标记只决定传输方式，不能替代 _require_token 或 owner/home/profile 校验。
        from fastapi import HTTPException
        with mock.patch.object(self.host, 'authorized', False), self.assertRaises(HTTPException):
            identity.http_scope(request)
        with mock.patch.object(self.host, 'owner', ''):
            self.failure('owner_required', identity.http_scope, request)
        request.state.hosted_http_authenticated = False
        self.host.profile = 'secondary'
        self.host.home = self.host.launch.parent / 'external'
        self.failure('profile_unsupported', identity.http_scope, request)
        self.host.home = self.host.launch
        self.host.profile = 'default'
        self.host.launch = self.host.home / 'other'
        self.failure('profile_unsupported', identity.http_scope, request)

    def test_allowed_profiles_keep_tool_and_http_namespaces_separate(self):
        scopes = {}
        request = types.SimpleNamespace(state=types.SimpleNamespace())
        # 固定 home、owner、conversation，单独验证 profile 参与两种哈希。
        for profile in ('default', 'coder-manager', 'ops', 'researcher'):
            with self.subTest(profile=profile), mock.patch.object(self.host, 'profile', profile):
                tokens = self.host.bind(profile=profile)
                try:
                    tool = identity.tool_scope({'conversation_id': 'conversation-a'})
                    http = identity.http_scope(request)
                    self.assertEqual((tool.profile, http.profile), (profile, profile))
                    self.assertEqual(tool.context, http.context)
                    self.assertEqual(tool.principal, self.host.owner)
                    expected_owner = 'hermes:' + hashlib.sha256(f'{self.host.owner}\0{profile}\0conversation-a'.encode()).hexdigest()
                    self.assertEqual(tool.owner, expected_owner)
                    scopes[profile] = tool
                finally:
                    self.host.unbind(tokens)
        self.assertNotEqual(scopes['default'].context, scopes['coder-manager'].context)
        self.assertNotEqual(scopes['default'].owner, scopes['coder-manager'].owner)
        self.assertEqual(len({scope.context for scope in scopes.values()}), len(scopes))
        self.assertEqual(len({scope.owner for scope in scopes.values()}), len(scopes))

    def test_cross_profile_bindings_are_rejected(self):
        for host_profile, task_profile in [('ops', 'default'), ('default', 'ops'),
                                           ('default', 'coder-manager'), ('coder-manager', 'default'),
                                           ('ops', 'researcher'), ('researcher', 'ops')]:
            with self.subTest(host=host_profile, task=task_profile), mock.patch.object(self.host, 'profile', host_profile):
                tokens = self.host.bind(profile=task_profile)
                try:
                    self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
                finally:
                    self.host.unbind(tokens)

    def test_coder_manager_keeps_remaining_identity_checks(self):
        with mock.patch.object(self.host, 'profile', 'coder-manager'):
            for actor, platform, key, kwargs, code in [
                ('foreign', 'local', 'key', {'conversation_id': 'conv'}, 'owner_required'),
                ('host-owner', 'remote', 'key', {'conversation_id': 'conv'}, 'platform_unsupported'),
                ('host-owner', 'local', '', {'conversation_id': 'conv'}, 'owner_required'),
                ('host-owner', 'local', 'key', {}, 'conversation_required'),
            ]:
                with self.subTest(code=code):
                    tokens = self.host.bind(actor=actor, profile='coder-manager', platform=platform, key=key)
                    try:
                        self.failure(code, identity.tool_scope, kwargs)
                    finally:
                        self.host.unbind(tokens)
            tokens = self.host.bind(profile='coder-manager')
            try:
                with mock.patch.object(self.host, 'launch', self.host.home / 'other'):
                    self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
                self.host.event = types.SimpleNamespace(user_id='')
                self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv'})
            finally:
                self.host.event = None
                self.host.unbind(tokens)

    def test_coder_manager_desktop_requires_authenticated_matching_session(self):
        with mock.patch.object(self.host, 'profile', 'coder-manager'):
            self.host.sessions['manager-ui'] = {'session_key': 'session-key', 'source': 'desktop',
                                               'profile_home': str(self.host.home), 'auth_user_id': self.host.owner}
            tokens = self.host.bind(actor='', profile='coder-manager', platform='', source='desktop', ui_session='manager-ui')
            try:
                scope = identity.tool_scope({'conversation_id': 'manager-conversation'})
                self.assertEqual(scope.profile, 'coder-manager')
                for field, value in [('auth_user_id', 'foreign'), ('session_key', 'other'),
                                     ('profile_home', str(self.host.home / 'other'))]:
                    with self.subTest(field=field), mock.patch.dict(self.host.sessions['manager-ui'], {field: value}):
                        self.failure('owner_required', identity.tool_scope, {'conversation_id': 'manager-conversation'})
            finally:
                self.host.unbind(tokens)

    def test_single_gateway_routes_coder_manager_tool_and_http(self):
        self.host.home = self.host.launch / 'profiles' / 'coder-manager'
        self.host.profile = 'coder-manager'
        for platform in ('local', 'desktop'):
            with self.subTest(platform=platform):
                tokens = self.host.bind(profile='coder-manager', platform=platform)
                try:
                    tool = identity.tool_scope({'conversation_id': 'routed-conversation'})
                    http = identity.http_scope(types.SimpleNamespace(state=types.SimpleNamespace()))
                    self.assertEqual((tool.home, tool.profile), (self.host.home.resolve(), 'coder-manager'))
                    self.assertEqual(tool.context, http.context)
                    expected = 'hermes:' + hashlib.sha256(f'{self.host.owner}\0coder-manager\0routed-conversation'.encode()).hexdigest()
                    self.assertEqual(tool.owner, expected)
                finally:
                    self.host.unbind(tokens)

    def test_routed_empty_bound_profile_uses_verified_home_not_launch_profile(self):
        self.host.home = self.host.launch / 'profiles' / 'coder-manager'
        self.host.profile = 'coder-manager'
        tokens = self.host.bind(profile='coder-manager')
        try:
            expected = identity.tool_scope({'conversation_id': 'routed-conversation'})
        finally:
            self.host.unbind(tokens)
        tokens = self.host.bind(profile='')
        try:
            with mock.patch.dict(os.environ, {'HERMES_SESSION_PROFILE': 'ops'}):
                actual = identity.tool_scope({'conversation_id': 'routed-conversation', 'profile': 'ops'})
                self.assertEqual(actual, expected)
        finally:
            self.host.unbind(tokens)

    def test_gateway_rejects_external_deep_or_misnamed_profile_homes(self):
        launch = self.host.launch
        cases = [(launch.parent / 'external-coder-manager', 'coder-manager'),
                 (launch / 'coder-manager', 'coder-manager'),
                 (launch / 'profiles' / 'coder-manager' / 'nested', 'coder-manager'),
                 (launch / 'profiles' / 'coder-manager-extra', 'coder-manager'),
                 (launch / 'profiles' / 'ops', 'coder-manager'),
                 (launch / 'profiles' / 'coder-manager', 'default')]
        for home, profile in cases:
            with self.subTest(home=home, profile=profile), mock.patch.object(self.host, 'home', home), mock.patch.object(self.host, 'profile', profile):
                tokens = self.host.bind(profile=profile)
                try:
                    self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
                    self.failure('profile_unsupported', identity.http_scope, types.SimpleNamespace(state=types.SimpleNamespace()))
                finally:
                    self.host.unbind(tokens)

    def test_gateway_profile_symlink_cannot_escape_allowed_root(self):
        with tempfile.TemporaryDirectory(prefix='hermes-profile-route-') as directory:
            root = Path(directory)
            launch, external = root / 'launch', root / 'external'
            (launch / 'profiles').mkdir(parents=True)
            external.mkdir()
            link = launch / 'profiles' / 'coder-manager'
            link.symlink_to(external, target_is_directory=True)
            with mock.patch.object(self.host, 'launch', launch), mock.patch.object(self.host, 'home', link), mock.patch.object(self.host, 'profile', 'coder-manager'):
                tokens = self.host.bind(profile='coder-manager')
                try:
                    self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
                finally:
                    self.host.unbind(tokens)

    def test_routed_profile_keeps_other_identity_and_binding_checks(self):
        self.host.home = self.host.launch / 'profiles' / 'coder-manager'
        self.host.profile = 'coder-manager'
        for actor, profile, platform, key, kwargs, code in [
            ('foreign', 'coder-manager', 'local', 'key', {'conversation_id': 'conv'}, 'owner_required'),
            ('host-owner', 'coder-manager', 'remote', 'key', {'conversation_id': 'conv'}, 'platform_unsupported'),
            ('host-owner', 'coder-manager', 'local', '', {'conversation_id': 'conv'}, 'owner_required'),
            ('host-owner', 'coder-manager', 'local', 'key', {}, 'conversation_required'),
            ('host-owner', 'default', 'local', 'key', {'conversation_id': 'conv'}, 'profile_unsupported'),
            ('host-owner', 'ops', 'local', 'key', {'conversation_id': 'conv'}, 'profile_unsupported'),
            ('host-owner', None, 'local', 'key', {'conversation_id': 'conv'}, 'owner_required'),
        ]:
            with self.subTest(code=code, profile=profile):
                tokens = self.host.bind(actor=actor, profile=profile, platform=platform, key=key)
                try:
                    self.failure(code, identity.tool_scope, kwargs)
                finally:
                    self.host.unbind(tokens)
        variables = self.host.variables
        tokens = [(self.host.session_key, self.host.session_key.set('key')),
                  (variables['HERMES_SESSION_ACTOR_ID'], variables['HERMES_SESSION_ACTOR_ID'].set(self.host.owner)),
                  (variables['HERMES_SESSION_PLATFORM'], variables['HERMES_SESSION_PLATFORM'].set('local'))]
        try:
            with mock.patch.dict(os.environ, {'HERMES_SESSION_PROFILE': 'coder-manager'}):
                self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv', 'profile': 'coder-manager'})
        finally:
            self.host.unbind(tokens)

    def test_arbitrary_legal_profiles_work_in_launch_and_routed_homes(self):
        launch = self.host.launch
        for name in ('ops', 'researcher'):
            for routed in (False, True):
                self.host.home = launch / 'profiles' / name if routed else launch
                self.host.profile = name
                for task_profile in (name, ''):
                    with self.subTest(name=name, routed=routed, task_profile=task_profile):
                        tokens = self.host.bind(profile=task_profile)
                        try:
                            tool = identity.tool_scope({'conversation_id': 'same-conversation'})
                            http = identity.http_scope(types.SimpleNamespace(state=types.SimpleNamespace()))
                            self.assertEqual((tool.profile, http.profile), (name, name))
                            self.assertEqual(tool.context, http.context)
                            self.assertEqual(tool.principal, self.host.owner)
                        finally:
                            self.host.unbind(tokens)

    def test_new_profiles_keep_owner_platform_and_session_boundaries(self):
        for name in ('ops', 'researcher'):
            self.host.home = self.host.launch / 'profiles' / name
            self.host.profile = name
            for actor, platform, key, kwargs, code in [
                ('foreign', 'local', 'key', {'conversation_id': 'conv'}, 'owner_required'),
                ('host-owner', 'remote', 'key', {'conversation_id': 'conv'}, 'platform_unsupported'),
                ('host-owner', 'local', '', {'conversation_id': 'conv'}, 'owner_required'),
                ('host-owner', 'local', 'key', {}, 'conversation_required'),
            ]:
                with self.subTest(name=name, code=code):
                    tokens = self.host.bind(actor=actor, profile=name, platform=platform, key=key)
                    try:
                        self.failure(code, identity.tool_scope, kwargs)
                    finally:
                        self.host.unbind(tokens)

    def test_invalid_host_profile_is_rejected_without_type_errors(self):
        for profile in ('', None, []):
            with self.subTest(profile=profile), mock.patch.object(self.host, 'profile', profile):
                tokens = self.host.bind()
                try:
                    self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
                finally:
                    self.host.unbind(tokens)

    def test_env_fallback_and_same_name_contextvars_cannot_authorize(self):
        env = {'HERMES_SESSION_ACTOR_ID': self.host.owner, 'HERMES_SESSION_PROFILE': 'default',
               'HERMES_SESSION_PLATFORM': 'local'}
        with mock.patch.dict(os.environ, env):
            self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv'})
            key = self.host.session_key.set('key')
            fake = [(contextvars.ContextVar(name), value) for name, value in env.items()]
            tokens = [(var, var.set(value)) for var, value in fake]
            try:
                self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv'})
            finally:
                self.host.unbind(tokens)
                self.host.session_key.reset(key)

    def test_bound_actor_profile_platform_and_dynamic_actor(self):
        for actor, profile, platform, code in [('foreign', 'default', 'local', 'owner_required'),
                                                ('host-owner', ' ', 'local', 'profile_unsupported'),
                                                ('host-owner', 'secondary', 'local', 'profile_unsupported'),
                                                ('host-owner', 'default', 'remote', 'platform_unsupported')]:
            with self.subTest(actor=actor, profile=profile, platform=platform):
                tokens = self.host.bind(actor, profile, platform)
                try:
                    self.failure(code, identity.tool_scope, {'session_id': 's'})
                finally:
                    self.host.unbind(tokens)
        tokens = self.host.bind()
        try:
            self.host.event = types.SimpleNamespace(user_id='')
            self.failure('owner_required', identity.tool_scope, {'session_id': 's'})
        finally:
            self.host.unbind(tokens)

    def test_empty_bound_profile_matches_explicit_default(self):
        for platform in ('local', 'desktop'):
            with self.subTest(platform=platform):
                tokens = self.host.bind(profile='default', platform=platform)
                try:
                    expected = identity.tool_scope({'conversation_id': 'conversation-a'})
                finally:
                    self.host.unbind(tokens)
                tokens = self.host.bind(profile='', platform=platform)
                try:
                    actual = identity.tool_scope({'conversation_id': 'conversation-a'})
                    self.assertEqual(actual, expected)
                    self.assertEqual(actual.profile, 'default')
                    other = identity.tool_scope({'conversation_id': 'conversation-b'})
                    self.assertNotEqual(actual.owner, other.owner)
                finally:
                    self.host.unbind(tokens)

    def test_empty_bound_profile_requires_verified_default_launch(self):
        tokens = self.host.bind(profile='')
        try:
            with mock.patch.object(self.host, 'launch', self.host.home / 'other'):
                self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
            with mock.patch.object(self.host, 'profile', 'secondary'), mock.patch.object(self.host, 'home', self.host.launch.parent / 'external'):
                self.failure('profile_unsupported', identity.tool_scope, {'conversation_id': 'conv'})
        finally:
            self.host.unbind(tokens)

    def test_empty_profile_keeps_actor_platform_session_and_conversation_checks(self):
        for actor, platform, key, kwargs, code in [
            ('foreign', 'local', 'key', {'conversation_id': 'conv'}, 'owner_required'),
            ('host-owner', 'remote', 'key', {'conversation_id': 'conv'}, 'platform_unsupported'),
            ('host-owner', 'local', '', {'conversation_id': 'conv'}, 'owner_required'),
            ('host-owner', 'local', 'key', {}, 'conversation_required'),
        ]:
            with self.subTest(code=code):
                tokens = self.host.bind(actor=actor, profile='', platform=platform, key=key)
                try:
                    self.failure(code, identity.tool_scope, kwargs)
                finally:
                    self.host.unbind(tokens)
        tokens = self.host.bind(profile='')
        try:
            self.host.event = types.SimpleNamespace(user_id='')
            self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv'})
        finally:
            self.host.event = None
            self.host.unbind(tokens)

    def test_missing_or_non_string_profile_cannot_be_supplied_by_env_or_args(self):
        variables = self.host.variables
        tokens = [(self.host.session_key, self.host.session_key.set('key')),
                  (variables['HERMES_SESSION_ACTOR_ID'], variables['HERMES_SESSION_ACTOR_ID'].set(self.host.owner)),
                  (variables['HERMES_SESSION_PLATFORM'], variables['HERMES_SESSION_PLATFORM'].set('local'))]
        try:
            with mock.patch.dict(os.environ, {'HERMES_SESSION_PROFILE': 'default'}):
                self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv', 'profile': 'default'})
        finally:
            self.host.unbind(tokens)
        tokens = self.host.bind(profile=None)
        try:
            self.failure('owner_required', identity.tool_scope, {'conversation_id': 'conv'})
        finally:
            self.host.unbind(tokens)

    def test_desktop_owner_actor_shares_login_but_not_other_conversation_grants(self):
        tokens = self.host.bind(platform='desktop')
        try:
            desktop = identity.tool_scope({'conversation_id': 'conversation-a'})
            other = identity.tool_scope({'conversation_id': 'conversation-b'})
        finally:
            self.host.unbind(tokens)
        tokens = self.host.bind()
        try:
            local = identity.tool_scope({'conversation_id': 'conversation-a'})
            self.assertEqual(desktop, local)
            self.assertEqual(desktop.context, other.context)
            self.assertNotEqual(desktop.owner, other.owner)
        finally:
            self.host.unbind(tokens)

    def test_webapp_source_uses_authenticated_bound_ui_session(self):
        self.host.sessions['web-ui'] = {'session_key': 'session-key', 'source': 'desktop',
                                        'profile_home': None, 'auth_user_id': self.host.owner}
        tokens = self.host.bind(actor='', platform='', source='desktop', ui_session='web-ui')
        try:
            first = identity.tool_scope({'conversation_id': 'web-conversation', 'session_id': 'before'})
            rotated = identity.tool_scope({'conversation_id': 'web-conversation', 'session_id': 'after'})
            self.assertEqual(first, rotated)
            self.assertEqual(first.principal, self.host.owner)
            self.assertEqual(first.context, identity.http_scope(types.SimpleNamespace(state=types.SimpleNamespace())).context)
            for field, value in [('auth_user_id', None), ('auth_user_id', 'foreign'),
                                 ('session_key', 'other-key'), ('source', 'telegram'),
                                 ('profile_home', str(self.host.home / 'other'))]:
                with self.subTest(field=field, value=value):
                    with mock.patch.dict(self.host.sessions['web-ui'], {field: value}):
                        self.failure('owner_required', identity.tool_scope, {'conversation_id': 'web-conversation'})
            self.host.sessions.clear()
            self.failure('owner_required', identity.tool_scope, {'conversation_id': 'web-conversation'})
        finally:
            self.host.unbind(tokens)

    def test_webapp_identity_cannot_come_from_env_args_or_a_different_actor(self):
        self.host.sessions['web-ui'] = {'session_key': 'session-key', 'source': 'desktop',
                                        'auth_user_id': self.host.owner}
        env = {'HERMES_SESSION_SOURCE': 'desktop', 'HERMES_UI_SESSION_ID': 'web-ui'}
        tokens = self.host.bind(actor='', platform='')
        try:
            with mock.patch.dict(os.environ, env):
                self.failure('owner_required', identity.tool_scope,
                             {'conversation_id': 'web', 'source': 'desktop', 'ui_session_id': 'web-ui'})
        finally:
            self.host.unbind(tokens)
        for actor in ('foreign', self.host.owner):
            tokens = self.host.bind(actor=actor, platform='desktop', source='desktop', ui_session='web-ui')
            try:
                if actor == self.host.owner:
                    self.host.event = types.SimpleNamespace(user_id='')
                self.failure('owner_required', identity.tool_scope, {'conversation_id': 'web'})
            finally:
                self.host.event = None
                self.host.unbind(tokens)

    def test_conversation_id_precedes_rotating_session_id(self):
        tokens = self.host.bind()
        try:
            a = identity.tool_scope({'conversation_id': 'conversation-a', 'session_id': 'before'})
            b = identity.tool_scope({'conversation_id': 'conversation-a', 'session_id': 'after'})
            c = identity.tool_scope({'conversation_id': 'conversation-b', 'session_id': 'before'})
            fallback = identity.tool_scope({'session_id': 'before'})
            self.assertEqual(a.owner, b.owner)
            self.assertNotEqual(a.owner, c.owner)
            self.assertNotEqual(a.owner, fallback.owner)
            self.assertEqual(a.context, c.context)
            self.assertEqual(a.principal, self.host.owner)
            self.failure('conversation_required', identity.tool_scope, {})
        finally:
            self.host.unbind(tokens)
