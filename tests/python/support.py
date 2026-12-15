"""Hermes 宿主接口替身；这些测试验证契约，不代表完整宿主集成。"""
import contextvars
import importlib.util
import os
from pathlib import Path
import sys
import threading
import types
from unittest import mock

from fastapi import HTTPException

ROOT = Path(__file__).resolve().parents[2]
_spec = importlib.util.spec_from_file_location('hermes_coder_test_api', ROOT / 'dashboard' / 'plugin_api.py')
api = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(api)
identity, bridge = api.identity, api.bridge


class Host:
    """模拟 0.23.3 宿主公开调用及其 ContextVar 存储语义。"""
    def __init__(self):
        self.home = Path('/tmp/hermes-contract-home')
        self.launch = self.home
        self.profile = 'default'
        self.owner = 'host-owner'
        self.isolation = 'in_process'
        self.authorized = True
        self.event = None
        names = ('HERMES_SESSION_ACTOR_ID', 'HERMES_SESSION_PROFILE', 'HERMES_SESSION_PLATFORM',
                 'HERMES_SESSION_SOURCE', 'HERMES_UI_SESSION_ID')
        self.variables = {name: contextvars.ContextVar(name) for name in names}
        self.session_key = contextvars.ContextVar('session_key', default='')
        constants = types.ModuleType('hermes_constants')
        constants.get_hermes_home = lambda: self.home
        constants.get_routing_process_hermes_home = lambda: self.launch
        constants.profile_name_for_home = lambda home: self.profile
        owner = types.ModuleType('gateway.owner_identity')
        owner.host_owner_subject = lambda: self.owner
        session = types.ModuleType('gateway.session_context')
        session._VAR_MAP = self.variables
        session.bound_session_key = self.session_key.get
        session.get_session_env = self.get_session_env
        web = types.ModuleType('hermes_cli.web_server')
        web._require_token = self.require_token
        isolation = types.ModuleType('hermes_cli.plugin_isolation')
        isolation.ISOLATION_HOST = 'host'
        isolation.isolation_mode = lambda: self.isolation
        self.sessions = {}
        desktop = types.ModuleType('tui_gateway.server')
        desktop._sessions = self.sessions
        desktop._sessions_lock = threading.Lock()
        desktop._session_auth_user_id = lambda session: session.get('auth_user_id')
        self.modules = {'hermes_constants': constants, 'gateway': types.ModuleType('gateway'),
                        'gateway.owner_identity': owner, 'gateway.session_context': session,
                        'hermes_cli': types.ModuleType('hermes_cli'),
                        'hermes_cli.web_server': web, 'hermes_cli.plugin_isolation': isolation,
                        'tui_gateway.server': desktop}
        self.patch = mock.patch.dict(sys.modules, self.modules)

    def require_token(self, request):
        if not self.authorized:
            raise HTTPException(status_code=401, detail='unauthorized')

    def get_session_env(self, name, default=''):
        if name == 'HERMES_SESSION_ACTOR_ID' and self.event is not None and self.event.user_id == '':
            return ''
        try:
            return self.variables[name].get()
        except LookupError:
            return os.environ.get(name, default)

    def bind(self, actor='host-owner', profile='default', platform='local', key='session-key',
             source='', ui_session=''):
        tokens = [(self.session_key, self.session_key.set(key))]
        for name, value in zip(self.variables, (actor, profile, platform, source, ui_session)):
            tokens.append((self.variables[name], self.variables[name].set(value)))
        return tokens

    @staticmethod
    def unbind(tokens):
        for variable, token in reversed(tokens):
            variable.reset(token)

    def __enter__(self):
        self.patch.start()
        return self

    def __exit__(self, *args):
        self.patch.stop()
