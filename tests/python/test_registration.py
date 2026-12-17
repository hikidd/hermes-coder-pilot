"""插件工具注册和调用的宿主契约测试。"""
import json
import os
import unittest
from unittest import mock

from support import Host, ROOT, api, bridge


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

    async def test_upload_tool_accepts_trusted_local_session_with_empty_profile(self):
        with Host() as host:
            host.owner = 'uid:1001'
            tokens = host.bind(actor=host.owner, profile='', platform='local', key='agent:main:local:dm:synthetic')
            try:
                ctx = Context()
                api._package_module.register(ctx)
                handler = ctx.registered['coder_upload_file']['handler']
                expected = {'url': 'https://dump.kidd.one/synthetic.txt', 'password': 'synthetic-password', 'bytes': 9}
                with mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock, return_value=expected) as call:
                    args = {'path': '/tmp/synthetic.txt'}
                    result = json.loads(await handler(args, conversation_id='real-local-conversation'))
                    self.assertEqual(result, expected)
                    call.assert_awaited_once()
                    scope, name, actual_args = call.await_args.args
                    self.assertEqual((scope.profile, scope.principal), ('default', host.owner))
                    self.assertEqual(name, 'coder_upload_file')
                    self.assertEqual(actual_args, args)
            finally:
                host.unbind(tokens)

    async def test_coder_manager_tools_use_their_own_profile_scope(self):
        with Host() as host:
            host.profile = 'coder-manager'
            tokens = host.bind(profile='coder-manager')
            try:
                ctx = Context()
                api._package_module.register(ctx)
                for name, args in [('coder_list_workspaces', {}), ('coder_upload_file', {'path': '/tmp/synthetic.txt'})]:
                    with self.subTest(tool=name), mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock, return_value={'ok': True}) as call:
                        result = json.loads(await ctx.registered[name]['handler'](args, conversation_id='real-manager-conversation'))
                        self.assertEqual(result, {'ok': True})
                        call.assert_awaited_once()
                        scope, actual_name, actual_args = call.await_args.args
                        self.assertEqual((scope.profile, scope.principal), ('coder-manager', host.owner))
                        self.assertEqual((actual_name, actual_args), (name, args))
            finally:
                host.unbind(tokens)

    async def test_single_gateway_routed_coder_manager_tools_reach_bridge(self):
        with Host() as host:
            host.home = host.launch / 'profiles' / 'coder-manager'
            host.profile = 'coder-manager'
            ctx = Context()
            api._package_module.register(ctx)
            for task_profile in ('coder-manager', ''):
                tokens = host.bind(profile=task_profile)
                try:
                    for name, args in [('coder_list_workspaces', {}), ('coder_upload_file', {'path': '/tmp/synthetic.txt'}),
                                       ('coder_download_file', {'url': 'https://dump.kidd.one/synthetic.txt'})]:
                        with self.subTest(profile=task_profile, tool=name), mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock, return_value={'ok': True}) as call:
                            result = json.loads(await ctx.registered[name]['handler'](args, conversation_id='real-routed-conversation'))
                            self.assertEqual(result, {'ok': True})
                            scope, actual_name, actual_args = call.await_args.args
                            self.assertEqual((scope.home, scope.profile, scope.principal), (host.home.resolve(), 'coder-manager', host.owner))
                            self.assertEqual((actual_name, actual_args), (name, args))
                            call.assert_awaited_once()
                finally:
                    host.unbind(tokens)

    async def test_arbitrary_profile_tools_reach_bridge_in_own_scope(self):
        with Host() as host:
            ctx = Context()
            api._package_module.register(ctx)
            for profile in ('ops', 'researcher'):
                host.home = host.launch / 'profiles' / profile
                host.profile = profile
                tokens = host.bind(profile='')
                try:
                    for name, args in [('coder_list_workspaces', {}), ('coder_upload_file', {'path': '/tmp/synthetic.txt'})]:
                        with self.subTest(profile=profile, tool=name), mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock, return_value={'ok': True}) as call:
                            result = json.loads(await ctx.registered[name]['handler'](args, conversation_id='real-profile-conversation'))
                            self.assertEqual(result, {'ok': True})
                            call.assert_awaited_once()
                            scope = call.await_args.args[0]
                            self.assertEqual((scope.home, scope.profile, scope.principal), (host.home.resolve(), profile, host.owner))
                finally:
                    host.unbind(tokens)

    async def test_unbound_call_cannot_supply_cron_identity(self):
        with Host() as host:
            claims = {'job_id': 'synthetic-job', 'execution_id': 'synthetic-run',
                      'conversation_id': 'synthetic-conversation', 'owner': host.owner,
                      'profile': 'default'}
            env = {'HERMES_CRON_SESSION': '1', 'HERMES_SESSION_ACTOR_ID': host.owner,
                   'HERMES_SESSION_PROFILE': 'default', 'HERMES_SESSION_PLATFORM': 'local'}
            args = {'workspaceId': '7d7873c0-2a80-45a2-81c8-4cc98bffadb5',
                    'agentId': 'bae03039-5a07-4655-8fe0-60dafe74b9b7', 'slot': 2,
                    'requestId': 'synthetic-request', 'task': '执行合成测试任务', 'cursor': 'synthetic-cursor'}
            with mock.patch.dict(os.environ, env), mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock) as call:
                handler = api._package_module._handler('coder_send_task')
                for parameters, metadata in ((args, claims), ({**args, **claims}, {})):
                    with self.subTest(metadata=bool(metadata)):
                        result = json.loads(await handler(parameters, **metadata))
                        self.assertEqual(result['error']['code'], 'owner_required')
                call.assert_not_awaited()

    async def test_args_cannot_supply_host_conversation(self):
        with Host() as host:
            tokens = host.bind()
            try:
                handler = api._package_module._handler('coder_list_workspaces')
                with mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock, return_value={'ok': True}) as call:
                    result = json.loads(await handler({'conversation_id': 'forged', 'session_id': 'forged'}))
                    self.assertEqual(result['error']['code'], 'conversation_required')
                    call.assert_not_awaited()
                    self.assertEqual(json.loads(await handler({'conversation_id': 'forged'}, conversation_id='real')), {'ok': True})
                    scope, _, _ = call.await_args.args
                    self.assertEqual(scope.owner, api.identity.tool_scope({'conversation_id': 'real'}).owner)
                    invalid = await handler([])
                    self.assertIn('工具参数', invalid)
                    self.assertEqual(json.loads(invalid)['error']['code'], 'invalid_args')
            finally:
                host.unbind(tokens)
