"""看板 worker 的宿主运行身份、profile 开关和授权边界。"""
from contextlib import closing
from contextvars import ContextVar
import json
import os
from pathlib import Path
import sqlite3
import stat
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest import mock

import httpx
from fastapi import FastAPI
from support import Host, api, bridge, identity


@unittest.skipIf(bridge.IS_WINDOWS, '看板授权仅支持 POSIX')
class KanbanTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.host = self.enterContext(Host())
        self.host.launch = Path(self.enterContext(TemporaryDirectory())).resolve()
        self.host.profile = 'dev'
        self.host.home = self.host.launch / 'profiles' / self.host.profile
        self.host.home.mkdir(parents=True, mode=0o700)
        # 文件名中的 URI 特殊字符应按普通路径打开。
        self.path = self.host.launch / 'board #1?.db'
        self.claim = {'db': str(self.path), 'task_id': 't_aabbccdd', 'run_id': 42,
                      'claim_lock': 'dispatcher-lock', 'profile': self.host.profile}
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('CREATE TABLE tasks (id TEXT PRIMARY KEY, status TEXT, current_run_id INTEGER, claim_lock TEXT, assignee TEXT)')
            db.execute('INSERT INTO tasks VALUES (?, ?, ?, ?, ?)',
                       (self.claim['task_id'], 'running', self.claim['run_id'], self.claim['claim_lock'], self.host.profile))
        self.active = ContextVar('test_active_kanban_policy', default=None)
        self.enterContext(mock.patch.dict(sys.modules, {
            'gateway.session_policy': SimpleNamespace(active_policy=self.active.get),
            'hermes_cli.profiles': SimpleNamespace(resolve_profile_env=self.resolve_profile_env),
        }))
        self.scope = identity._host_identity()
        self.handler = api._package_module._handler('coder_list_workspaces')
        self.forward = self.enterContext(mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock,
                                                           return_value={'workspaces': []}))

    def resolve_profile_env(self, name):
        profiles = {'default': self.host.launch, 'dev': self.host.launch / 'profiles' / 'dev'}
        if name not in profiles:
            raise FileNotFoundError(name)
        return str(profiles[name])

    def client(self):
        app = FastAPI()
        app.include_router(api.router, prefix='/api/plugins/coder-pilot')
        return httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url='http://test/api/plugins/coder-pilot/')

    def policy(self, **claim):
        return SimpleNamespace(source='kanban', platform='cli', kanban_json=json.dumps({**self.claim, **claim}))

    def bind(self, policy):
        self.addCleanup(self.active.reset, self.active.set(policy))

    async def grant(self):
        async with self.client() as client:
            response = await client.post('kanban/grant', json={})
        self.assertEqual(response.status_code, 200)
        self.assertTrue(response.json()['enabled'])

    async def call(self, **kwargs):
        return json.loads(await self.handler({'scope': 'all'}, **kwargs))

    async def assert_denied(self, **kwargs):
        self.assertEqual((await self.call(**kwargs))['error']['code'], 'owner_required')

    async def test_claimed_worker_uses_current_profile_for_name_and_path(self):
        await self.grant()
        self.bind(self.policy())
        self.assertEqual(await self.call(), {'workspaces': []})
        scope, name, args = self.forward.await_args.args
        self.assertEqual((scope.home, scope.profile, scope.principal), self.scope)
        self.assertTrue(scope.owner.startswith('hermes-kanban:'))
        self.assertEqual((name, args), ('coder_list_workspaces', {'scope': 'all'}))
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute('UPDATE tasks SET assignee=?', (str(self.host.home),))
        self.bind(self.policy(profile=str(self.host.home)))
        self.assertEqual(await self.call(), {'workspaces': []})
        self.assertEqual(self.forward.await_args.args[0], scope)

    async def test_untrusted_policy_environment_and_model_arguments_are_denied(self):
        await self.grant()
        policy = self.policy()
        with mock.patch.dict(os.environ, {'HERMES_SESSION_SOURCE': 'kanban', 'HERMES_PROFILE': self.host.profile,
                                          'HERMES_KANBAN_TASK': self.claim['task_id'], 'HERMES_KANBAN_DB': str(self.path),
                                          'HERMES_KANBAN_RUN_ID': '42', 'HERMES_KANBAN_CLAIM_LOCK': self.claim['claim_lock']}):
            await self.assert_denied(policy=policy, **self.claim)
        for patch in ({'source': 'chat'}, {'platform': 'desktop'}, {'kanban_json': '{'},
                      {'kanban_json': '{}'}, {'kanban_json': 'null'}):
            with self.subTest(patch=patch):
                self.bind(SimpleNamespace(**{**vars(policy), **patch}))
                await self.assert_denied()
        self.forward.assert_not_awaited()

    async def test_live_claim_and_profile_must_match(self):
        await self.grant()
        missing_db = self.host.launch / 'missing.db'
        for patch in ({'db': str(missing_db)}, {'task_id': 'missing'}, {'run_id': 41}, {'run_id': True},
                      {'claim_lock': 'stale'}, {'profile': 'default'}):
            with self.subTest(patch=patch):
                self.bind(self.policy(**patch))
                await self.assert_denied()
        self.assertFalse(missing_db.exists())
        self.bind(self.policy())
        self.assertEqual(await self.call(), {'workspaces': []})
        with closing(sqlite3.connect(self.path)) as db:
            for column, value in (('status', 'done'), ('current_run_id', 43), ('claim_lock', 'reclaimed'),
                                  ('assignee', 'default')):
                with self.subTest(column=column):
                    db.execute(f'UPDATE tasks SET {column}=?', (value,))
                    db.commit()
                    await self.assert_denied()
                    db.execute('UPDATE tasks SET status=?, current_run_id=?, claim_lock=?, assignee=?',
                               ('running', self.claim['run_id'], self.claim['claim_lock'], self.host.profile))
                    db.commit()
        self.forward.assert_awaited_once()

    async def test_dashboard_owner_can_enable_and_revoke_only_current_profile(self):
        self.bind(self.policy())
        await self.assert_denied()
        async with self.client() as client:
            self.host.authorized = False
            self.assertEqual((await client.get('kanban/grants')).status_code, 401)
            for action in ('grant', 'revoke'):
                self.assertEqual((await client.post(f'kanban/{action}', json={})).status_code, 401)
            self.host.authorized = True
            self.assertEqual((await client.get('kanban/grants')).json(),
                             {'profile': 'dev', 'enabled': False, 'updatedAt': None})
            self.assertEqual((await client.post('kanban/grant', json={'profile': 'default'})).status_code, 400)
            grant = await client.post('kanban/grant', json={})
            self.assertEqual(grant.status_code, 200)
            self.assertEqual(grant.headers['cache-control'], 'no-store')
            self.assertTrue(grant.json()['updatedAt'])
            self.assertEqual((await client.get('kanban/grants')).json(), grant.json())
            self.assertEqual((await client.post('kanban/grant', json={})).json(), grant.json())
            self.assertEqual(await self.call(), {'workspaces': []})
            with mock.patch.object(self.host, 'home', self.host.launch), mock.patch.object(self.host, 'profile', 'default'):
                self.assertFalse((await client.get('kanban/grants')).json()['enabled'])
            revoke = await client.post('kanban/revoke', json={})
            self.assertEqual(revoke.status_code, 200)
            self.assertFalse(revoke.json()['enabled'])
            self.assertTrue(revoke.json()['updatedAt'])
            self.assertEqual((await client.get('kanban/grants')).json(), revoke.json())
        await self.assert_denied()
        directory = self.host.home / '.coder-pilot-cron'
        self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE((directory / 'cron-authorization.sqlite3').stat().st_mode), 0o600)
        self.forward.assert_awaited_once()

    async def test_bound_interactive_session_still_uses_tool_scope(self):
        await self.grant()
        self.bind(self.policy())
        self.addCleanup(self.host.unbind, self.host.bind(profile=self.host.profile))
        with mock.patch.object(identity, 'tool_scope', wraps=identity.tool_scope) as tool_scope:
            self.assertEqual(await self.call(conversation_id='trusted-chat'), {'workspaces': []})
        tool_scope.assert_called_once_with({'conversation_id': 'trusted-chat'})
        self.assertTrue(self.forward.await_args.args[0].owner.startswith('hermes:'))
        self.addCleanup(self.host.unbind, self.host.bind(actor='other-user', profile=self.host.profile))
        await self.assert_denied(conversation_id='trusted-chat')
        self.forward.assert_awaited_once()
