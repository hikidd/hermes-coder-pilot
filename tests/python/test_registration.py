"""插件工具注册和调用的宿主契约测试。"""
from contextvars import ContextVar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from threading import Thread
from types import SimpleNamespace
import unittest
from unittest import mock

from fastapi import FastAPI
import httpx
from support import Host, api, bridge


class Context:
    def __init__(self, collision=None):
        self.registered = {}
        self.collision = collision
        self.unload = None

    def register_tool(self, name, toolset, schema, handler, check_fn=None, requires_env=None,
                      is_async=False, description='', emoji='', override=False):
        if name == self.collision:
            return None
        self.registered[name] = dict(toolset=toolset, schema=schema, handler=handler,
                                     is_async=is_async, override=override)
        return object()

    def on_unload(self, callback):
        self.unload = callback
        return object()


class RegistrationTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.definitions = [
            {'name': name, 'description': name, 'parameters': {'type': 'object'}}
            for name in sorted(api._package_module.TOOL_NAMES)
        ]
        patch = mock.patch('pathlib.Path.read_text', return_value=json.dumps(self.definitions))
        patch.start()
        self.addCleanup(patch.stop)

    async def test_all_schemas_and_unload(self):
        definitions = self.definitions
        ctx = Context()
        api._package_module.register(ctx)
        self.assertEqual(len(ctx.registered), 11)
        self.assertEqual(set(ctx.registered), {
            'coder_list_workspaces', 'coder_list_sessions', 'coder_start_session',
            'coder_send_task', 'coder_read_output', 'coder_read_transcript', 'coder_interrupt', 'coder_send_keys',
            'coder_stop_session', 'coder_upload_file', 'coder_download_file',
        })
        self.assertEqual(set(ctx.registered), {item['name'] for item in definitions})
        for item in definitions:
            actual = ctx.registered[item['name']]
            self.assertEqual(actual['schema'], item)
            self.assertEqual(actual['toolset'], 'coder-pilot')
            self.assertTrue(actual['is_async'])
            self.assertFalse(actual['override'])
        self.assertIs(ctx.unload, bridge.close_all)

    async def test_rejects_duplicate_or_unexpected_names(self):
        for replacement in (self.definitions[0]['name'], 'coder_unexpected'):
            invalid = [dict(item) for item in self.definitions]
            invalid[-1]['name'] = replacement
            with self.subTest(replacement=replacement), \
                 mock.patch('pathlib.Path.read_text', return_value=json.dumps(invalid)):
                with self.assertRaises(RuntimeError):
                    api._package_module.register(Context())

    async def test_unload_closes_and_discards_runtime_leases(self):
        instance = mock.Mock()
        with mock.patch.dict(bridge._runtimes, {('home', 'root'): instance}, clear=True):
            ctx = Context()
            api._package_module.register(ctx)
            ctx.unload()
            instance.close.assert_called_once_with()
            self.assertFalse(bridge._runtimes)
            api._package_module.register(Context())

    async def test_collision_raises_without_override(self):
        names = [item['name'] for item in api._package_module._definitions()]
        ctx = Context(collision=names[1])
        with self.assertRaises(RuntimeError):
            api._package_module.register(ctx)
        self.assertEqual(set(ctx.registered), {names[0]})
        self.assertFalse(ctx.registered[names[0]]['override'])

    async def test_host_profile_is_used_instead_of_tool_metadata(self):
        with Host() as host:
            ctx = Context()
            api._package_module.register(ctx)
            handler = ctx.registered['coder_list_workspaces']['handler']
            args = {'scope': 'all'}
            for profile in ('default', 'coder-manager', 'ops', 'researcher'):
                with self.subTest(profile=profile), mock.patch.object(
                        bridge, 'call_tool', new_callable=mock.AsyncMock, return_value={'ok': True}) as call:
                    host.home = host.launch if profile == 'default' else host.launch / 'profiles' / profile
                    host.profile = profile
                    result = await handler(args, owner='other', profile='other', conversation_id='ignored')
                    self.assertEqual(json.loads(result), {'ok': True})
                    scope = bridge.Scope(host.home.resolve(), profile, host.owner, host.owner)
                    call.assert_awaited_once_with(scope, 'coder_list_workspaces', args)
                    self.assertEqual(json.loads(await handler([]))['error']['code'], 'invalid_args')
                    call.assert_awaited_once()


class CredentialTests(unittest.IsolatedAsyncioTestCase):
    async def test_all_callers_share_the_same_coder_credential(self):
        host = self.enterContext(Host())
        host.owner = 'uid:1001'
        host.launch = Path(self.enterContext(TemporaryDirectory(prefix='cp-'))).resolve()
        host.profile = 'test'
        host.home = host.launch / 'profiles' / host.profile
        host.home.mkdir(parents=True)
        self.enterContext(mock.patch.dict('os.environ', {'HERMES_CODER_TERMINAL_CONFIG': '{}'}))
        self.addCleanup(bridge.close_all)

        token = 'synthetic-coder-login'
        valid = True
        user = {'id': '11111111-1111-4111-8111-111111111111', 'username': 'fixture', 'name': 'fixture'}
        page = {'workspaces': [], 'count': 0, 'limit': 50, 'offset': 0}

        class Coder(BaseHTTPRequestHandler):
            def do_GET(self):
                if not valid or self.headers.get('Coder-Session-Token') != token:
                    self.send_error(401)
                    return
                path = self.path.split('?', 1)[0]
                response = {'/api/v2/users/me': user, '/api/v2/workspaces': page}.get(path)
                if response is None:
                    self.send_error(404)
                    return
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(json.dumps(response).encode())

            def log_message(self, *_):
                pass

        server = self.enterContext(ThreadingHTTPServer(('127.0.0.1', 0), Coder))
        thread = Thread(target=server.serve_forever, kwargs={'poll_interval': 0.01}, daemon=True)
        thread.start()
        self.addCleanup(thread.join, 3)
        self.addCleanup(server.shutdown)

        execution = ContextVar('cron_execution', default=None)
        policy = ContextVar('kanban_policy', default=None)
        self.enterContext(mock.patch.dict(sys.modules, {
            'gateway.session_policy': SimpleNamespace(active_policy=policy.get),
        }))
        session = host.modules['gateway.session_context']
        self.enterContext(mock.patch.object(session, 'bound_session_env', create=True, new=lambda name:
                          '1' if name == 'HERMES_CRON_SESSION' and execution.get() is not None else ''))
        ctx = Context()
        ctx.current_cron_execution = execution.get
        api._package_module.register(ctx)
        handler = ctx.registered['coder_list_workspaces']['handler']

        async def assert_callers(expected=None, *, error=None):
            for caller in ('interactive', 'cron', 'kanban'):
                with self.subTest(caller=caller, error=error):
                    tokens = host.bind(actor=host.owner, profile=host.profile, source=caller,
                                       key='interactive-session' if caller == 'interactive' else '')
                    cron_token = execution.set(SimpleNamespace(profile=host.profile) if caller == 'cron' else None)
                    policy_token = policy.set(SimpleNamespace(source='kanban', platform='cli') if caller == 'kanban' else None)
                    try:
                        result = json.loads(await handler({'scope': 'all'}, conversation_id='chat' if caller == 'interactive' else None))
                        if error:
                            self.assertEqual(result['error']['code'], error)
                        else:
                            self.assertEqual(result, expected)
                    finally:
                        policy.reset(policy_token)
                        execution.reset(cron_token)
                        host.unbind(tokens)

        app = FastAPI()
        app.include_router(api.router, prefix='/api/plugins/coder-pilot')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                     base_url='http://test/api/plugins/coder-pilot/') as client:
            context = bridge.Scope(host.home, host.profile, 'uid:1001').context
            directory = host.home / 'plugin-data' / 'coder-pilot' / 'contexts'
            credential = directory / context / 'credential.json'
            await assert_callers(error='login_required')
            self.assertFalse(credential.exists())

            login = await client.post('login', json={'url': f'http://127.0.0.1:{server.server_port}',
                                                    'token': token, 'remember': True})
            self.assertEqual(login.status_code, 200)
            self.assertTrue(login.json()['authenticated'])
            persisted = credential.read_bytes()
            ctx.unload()
            with mock.patch.object(host, 'authorized', False):
                self.assertEqual((await client.get('state')).status_code, 401)
                await assert_callers(page)
            self.assertEqual(list(directory.glob('*/credential.json')), [credential])
            self.assertEqual(credential.read_bytes(), persisted)

            valid = False
            await assert_callers(error='coder_401')
            logout = await client.post('logout', json={})
            self.assertEqual(logout.status_code, 200)
            self.assertFalse(credential.exists())
            await assert_callers(error='login_required')
