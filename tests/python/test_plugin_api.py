"""FastAPI 宿主挂载契约测试；上游和认证接口均为替身。"""
import asyncio
import json
import types
import unittest
from unittest import mock

from fastapi import FastAPI, Request
import httpx

from support import Host, api, bridge


class Upstream:
    def __init__(self, body=b'{"ok":true}', status=200, content_type='application/json'):
        self.body = body
        self.status_code = status
        self.headers = {'content-type': content_type}
        self.closed = False
        self.started = asyncio.Event()
        self.release = asyncio.Event()

    async def aiter_bytes(self):
        if self.headers['content-type'] == 'application/x-ndjson':
            yield b'{"chunk":1}\n'
            self.started.set()
            await self.release.wait()
            yield b'{"chunk":2}\n'
        else:
            yield self.body

    async def aclose(self):
        self.closed = True


class PluginApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.host = Host().__enter__()
        self.addCleanup(self.host.__exit__, None, None, None)
        app = FastAPI()
        self.hosted = False

        @app.middleware('http')
        async def hosted_auth_marker(request, call_next):
            # 模拟 plugin_host_http_auth.py 注入的可信 state，不读取客户端字段。
            request.state.hosted_http_authenticated = self.hosted
            return await call_next(request)

        app.include_router(api.router, prefix='/api/plugins/coder-pilot')
        self.http = httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url='http://test')
        self.addAsyncCleanup(self.http.aclose)
        self.upstream = Upstream()
        self.client = types.SimpleNamespace(aclose=mock.AsyncMock())
        self.open = mock.AsyncMock(return_value=(self.client, self.upstream))
        patch = mock.patch.object(bridge, 'open_response', self.open)
        patch.start()
        self.addCleanup(patch.stop)

    async def test_auth_scope_paths_and_methods(self):
        base = '/api/plugins/coder-pilot/'
        self.host.authorized = False
        response = await self.http.get(base + 'state')
        self.assertEqual((response.status_code, response.json()['error']['code']), (401, 'host_auth'))
        self.open.assert_not_awaited()
        self.host.authorized = True
        for path, method, status in [('bogus', 'GET', 404), ('internal/tools/coder_interrupt', 'POST', 404),
                                     ('state', 'POST', 405), ('state', 'PUT', 405),
                                     ('cron/preview', 'POST', 404), ('cron/grant', 'POST', 404),
                                     ('cron/revoke', 'POST', 404), ('cron/grants', 'GET', 404),
                                     ('kanban/grant', 'POST', 404), ('kanban/revoke', 'POST', 404),
                                     ('kanban/grants', 'GET', 404)]:
            response = await self.http.request(method, base + path)
            self.assertEqual(response.status_code, status)
        self.open.assert_not_awaited()
        self.host.isolation = 'host'
        response = await self.http.get(base + 'state')
        self.assertEqual((response.status_code, response.json()['terminalTransport']), (200, 'sse'))

    async def test_coder_manager_http_scope_keeps_auth_and_host_transport(self):
        self.host.profile = 'coder-manager'
        path = '/api/plugins/coder-pilot/state'
        response = await self.http.get(path)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.open.await_args.args[0].profile, 'coder-manager')
        self.open.reset_mock()
        self.host.authorized = False
        self.assertEqual((await self.http.get(path)).status_code, 401)
        self.open.assert_not_awaited()
        self.host.authorized = True
        self.hosted = True
        self.host.isolation = 'in_process'
        response = await self.http.get(path)
        self.assertEqual((response.status_code, response.json()['terminalTransport']), (200, 'snapshot'))
        self.open.reset_mock()
        self.host.profile = 'ops'
        self.host.home = self.host.launch.parent / 'external'
        response = await self.http.get(path)
        self.assertEqual((response.status_code, response.json()['error']['code']), (409, 'profile_unsupported'))
        self.open.assert_not_awaited()

    async def test_single_gateway_routed_http_uses_coder_manager_home(self):
        self.host.home = self.host.launch / 'profiles' / 'coder-manager'
        self.host.profile = 'coder-manager'
        response = await self.http.get('/api/plugins/coder-pilot/state')
        self.assertEqual(response.status_code, 200)
        scope = self.open.await_args.args[0]
        self.assertEqual((scope.home, scope.profile), (self.host.home.resolve(), 'coder-manager'))
        self.open.reset_mock()
        self.host.authorized = False
        self.assertEqual((await self.http.get('/api/plugins/coder-pilot/state')).status_code, 401)
        self.open.assert_not_awaited()
        self.host.authorized = True
        self.hosted = True
        response = await self.http.get('/api/plugins/coder-pilot/state')
        self.assertEqual((response.status_code, response.json()['terminalTransport']), (200, 'snapshot'))
        scope = self.open.await_args.args[0]
        self.assertEqual((scope.home, scope.profile), (self.host.home.resolve(), 'coder-manager'))

    async def test_arbitrary_profiles_http_keep_auth_and_profile_scope(self):
        for profile in ('ops', 'researcher'):
            self.host.home = self.host.launch / 'profiles' / profile
            self.host.profile = profile
            self.open.return_value = (self.client, Upstream())
            with self.subTest(profile=profile):
                response = await self.http.get('/api/plugins/coder-pilot/state')
                self.assertEqual(response.status_code, 200)
                scope = self.open.await_args.args[0]
                self.assertEqual((scope.home, scope.profile), (self.host.home.resolve(), profile))
                self.open.reset_mock()
                self.host.authorized = False
                self.assertEqual((await self.http.get('/api/plugins/coder-pilot/state')).status_code, 401)
                self.open.assert_not_awaited()
                self.host.authorized = True

    async def test_transport_marker_uses_only_authenticated_request_state(self):
        path = '/api/plugins/coder-pilot/state'
        for isolation, hosted, expected in [('in_process', True, 'snapshot'), ('host', False, 'sse')]:
            with self.subTest(isolation=isolation, hosted=hosted):
                self.host.isolation, self.hosted = isolation, hosted
                upstream = Upstream(b'{"authenticated":false,"terminalTransport":"untrusted"}')
                self.open.return_value = (self.client, upstream)
                with mock.patch.object(self.host.modules['hermes_cli.plugin_isolation'], 'isolation_mode', side_effect=AssertionError('不得读取隔离配置')):
                    response = await self.http.get(path + '?hosted_http_authenticated=true', headers={'X-Hosted-Http-Authenticated': 'true'})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.json(), {'authenticated': False, 'terminalTransport': expected})
                self.assertEqual(response.headers['cache-control'], 'no-store')
                self.assertTrue(upstream.closed)
        self.hosted = True
        self.host.authorized = False
        self.open.reset_mock()
        self.assertEqual((await self.http.get(path)).status_code, 401)
        self.open.assert_not_awaited()
        self.host.authorized = True
        self.host.owner = ''
        self.assertEqual((await self.http.get(path)).json()['error']['code'], 'owner_required')
        self.open.assert_not_awaited()

    async def test_host_snapshot_is_finite_and_stream_rejected_before_upstream(self):
        self.hosted = True
        self.host.isolation = 'in_process'
        path = '/api/plugins/coder-pilot/terminal/'
        response = await self.http.get(path + 'stream?id=view')
        self.assertEqual((response.status_code, response.json()['error']['code']), (409, 'streaming_unsupported'))
        self.open.assert_not_awaited()
        snapshot = {'text': '屏幕内容', 'cursor': 'revision', 'connected': True, 'writable': False,
                    'cols': 100, 'rows': 30, 'cursorX': 0, 'cursorY': 1}
        self.upstream.body = json.dumps(snapshot).encode()
        response = await asyncio.wait_for(self.http.get(path + 'state?id=view'), timeout=2)
        self.assertEqual((response.status_code, response.json()), (200, snapshot))
        self.assertEqual(self.open.await_args.args[1:3], ('GET', api.PREFIX + 'terminal/state'))
        self.assertEqual(self.open.await_args.args[4], 'id=view')
        self.assertTrue(self.upstream.closed)
        self.open.reset_mock()
        self.assertEqual((await self.http.post(path + 'state', json={})).status_code, 405)
        self.host.authorized = False
        self.assertEqual((await self.http.get(path + 'state?id=view')).status_code, 401)
        self.open.assert_not_awaited()

    async def test_state_invalid_json_and_upstream_errors_do_not_gain_transport(self):
        for body in (b'[]', b'{', b'null'):
            with self.subTest(body=body):
                upstream = Upstream(body)
                self.open.return_value = (self.client, upstream)
                response = await self.http.get('/api/plugins/coder-pilot/state')
                self.assertEqual((response.status_code, response.json()['error']['code']), (502, 'invalid_response'))
                self.assertTrue(upstream.closed)
        self.open.return_value = (self.client, Upstream(b'{"error":{"code":"unauthorized"}}', 403))
        response = await self.http.get('/api/plugins/coder-pilot/state')
        self.assertEqual((response.status_code, response.json()), (403, {'error': {'code': 'unauthorized'}}))

    async def test_stop_requires_auth_and_post_json(self):
        path = '/api/plugins/coder-pilot/terminal/stop'
        self.host.authorized = False
        self.assertEqual((await self.http.post(path, json={})).status_code, 401)
        self.host.authorized = True
        self.assertEqual((await self.http.get(path)).status_code, 405)
        self.assertEqual((await self.http.post(path, content='{', headers={'content-type': 'application/json'})).status_code, 400)
        self.open.assert_not_awaited()
        response = await self.http.post(path, json={'mode': 'graceful'})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.open.await_args.args[2], api.PREFIX + 'terminal/stop')
        self.assertTrue(self.upstream.closed)
        self.client.aclose.assert_awaited_once()

    async def test_json_body_status_and_limits(self):
        path = '/api/plugins/coder-pilot/login'
        for body, content_type, status, code in [(b'{', 'application/json', 400, 'invalid_json'),
                                                  (b'NaN', 'application/json', 400, 'invalid_json'),
                                                  (b'\xff', 'application/json', 400, 'invalid_json'),
                                                  (b'{}', 'text/plain', 415, 'content_type'),
                                                  (b' ' * (bridge.MAX_BODY + 1), 'application/json', 413, 'body_size')]:
            with self.subTest(status=status, body=body[:10]):
                response = await self.http.post(path, content=body, headers={'content-type': content_type})
                self.assertEqual((response.status_code, response.json()['error']['code']), (status, code))
        self.open.assert_not_awaited()
        payload = b'{"x":"' + b'a' * (bridge.MAX_BODY - 8) + b'"}'
        self.assertEqual(len(payload), bridge.MAX_BODY)
        response = await self.http.post(path, content=payload, headers={'content-type': 'application/json'})
        self.assertEqual((response.status_code, response.json()), (200, {'ok': True}))
        self.assertEqual(self.open.await_args.args[3], payload)
        self.assertTrue(self.upstream.closed)
        self.client.aclose.assert_awaited_once()
        self.upstream = Upstream(b'{"error":{"code":"unauthorized"}}', 403)
        self.open.return_value = (self.client, self.upstream)
        response = await self.http.post(path, json={})
        self.assertEqual((response.status_code, response.json()['error']['code']), (403, 'unauthorized'))

    async def test_stream_first_chunk_and_cancellation_close_upstream(self):
        self.upstream = Upstream(content_type='application/x-ndjson')
        self.open.return_value = (self.client, self.upstream)
        scope = {'type': 'http', 'http_version': '1.1', 'method': 'GET', 'scheme': 'http',
                 'path': '/terminal/stream', 'raw_path': b'/terminal/stream', 'query_string': b'',
                 'headers': [], 'server': ('test', 80), 'client': ('test', 123)}
        request = Request(scope)
        response = await api.proxy('terminal/stream', request)
        self.assertEqual(response.headers['x-accel-buffering'], 'no')
        self.assertEqual(await response.body_iterator.__anext__(), b'{"chunk":1}\n')
        self.assertFalse(self.upstream.closed)
        pending = asyncio.create_task(response.body_iterator.__anext__())
        await self.upstream.started.wait()
        pending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pending
        self.assertTrue(self.upstream.closed)
        self.client.aclose.assert_awaited_once()

    async def test_invalid_stream_and_failed_read_are_closed(self):
        response = await self.http.get('/api/plugins/coder-pilot/terminal/stream')
        self.assertEqual((response.status_code, response.json()['error']['code']), (502, 'invalid_stream'))
        self.assertTrue(self.upstream.closed)
        self.client.aclose.assert_awaited_once()
