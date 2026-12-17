"""定时授权、可信快照和持久投递的回归；不需要访问真实 Coder。"""
import asyncio
from contextvars import ContextVar
from dataclasses import dataclass, replace
import json
import os
from pathlib import Path
import sqlite3
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest import mock

import httpx
from fastapi import FastAPI
from support import Host, api, bridge

cron = api.cron
JOB_ID = '0123456789ab'
FIELDS = frozenset({'prompt', 'name', 'schedule', 'deliver', 'enabled_toolsets', 'failure_deliver', 'skills'})
TARGET = {'workspaceId': '7d7873c0-2a80-45a2-81c8-4cc98bffadb5',
          'agentId': 'bae03039-5a07-4655-8fe0-60dafe74b9b7', 'slot': 2}
ARGS = {**TARGET, 'requestId': 'caller-request', 'task': '执行合成测试任务', 'cursor': 'cursor'}
TOOLS = ['coder_start_session', 'coder_send_task', 'coder_read_output', 'coder_read_transcript']
OTHER_TARGET = {'workspaceId': '99999999-9999-4999-8999-999999999999',
                'agentId': '11111111-2222-4333-8444-555555555555', 'slot': 5}
PATROL_CALLS = {
    'coder_list_workspaces': {'scope': 'all', 'offset': 50},
    'coder_list_sessions': {key: value for key, value in TARGET.items() if key != 'slot'},
    'coder_read_output': OTHER_TARGET,
    'coder_read_transcript': {**TARGET, 'offset': 0},
    'coder_start_session': TARGET,
    'coder_send_task': {**ARGS, 'inputMode': 'paste'},
    'coder_send_keys': {**TARGET, 'requestId': 'key-request', 'cursor': 'cursor', 'key': 'enter', 'intent': 'answer'},
    'coder_interrupt': {**OTHER_TARGET, 'requestId': 'interrupt-request'},
    'coder_stop_session': {**TARGET, 'requestId': 'stop-request', 'mode': 'force'},
    'coder_upload_file': {'path': '/tmp/synthetic.txt'},
    'coder_download_file': {'url': 'https://dump.kidd.one/synthetic'},
}


@dataclass(frozen=True)
class Execution:
    job_id: str = JOB_ID
    source: str = 'builtin'
    execution_id: str = 'a' * 32
    scheduled_instant: str = '2026-12-18T09:00:00+08:00'
    profile: str = 'default'


@unittest.skipIf(bridge.IS_WINDOWS, '定时授权首版仅支持 POSIX')
class CronTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = self.enterContext(TemporaryDirectory())
        self.host = self.enterContext(Host())
        self.host.launch = self.host.home = Path(directory).resolve()
        self.profile = self.host.home / 'profiles' / 'dev'
        self.profile.mkdir(parents=True, mode=0o700)
        self.scope = bridge.Scope(self.host.home, self.host.profile, self.host.owner)
        self.job = {'id': JOB_ID, 'name': '受控派发', 'prompt': '执行合成测试任务', 'enabled': True,
                    'state': 'scheduled', 'created_at': '2026-12-01T00:00:00+00:00',
                    'repeat': {'times': None, 'completed': 0}, 'deliver': 'local',
                    'schedule': {'kind': 'cron', 'expr': '0 9 * * *'}, 'enabled_toolsets': ['coder-pilot', 'no_mcp']}
        self.save(self.job)
        self.execution = ContextVar('test_cron_execution', default=None)
        self.cron_flag = ContextVar('test_cron_flag', default='')
        self.host.modules['gateway.session_context'].bound_session_env = lambda name: self.cron_flag.get()

        def enter(job, execution_id, record):
            execution = Execution(job['id'], record.get('source', 'builtin'), execution_id,
                                  record.get('scheduled_instant', Execution.scheduled_instant), self.host.profile)
            return self.execution.set(execution)

        def run_identified(run_job, job, execution_id, **options):
            outer = self.execution.get()
            token = enter(job, execution_id, {'source': outer.source,
                                               'scheduled_instant': outer.scheduled_instant})
            try:
                return run_job(job, execution_id=execution_id, **options)
            finally:
                self.execution.reset(token)

        def fire(job, **options):
            callback, frozen, record, extra_prompt = self.work
            outer = enter(job, job['execution_id'], record)
            try:
                return self.gateway._run_identified(callback, frozen, job['execution_id'], extra_prompt=extra_prompt)
            finally:
                self.execution.reset(outer)

        self.gateway = SimpleNamespace(__name__=__name__, _run_identified=run_identified)
        self.scheduler = SimpleNamespace(__name__=__name__, run_one_job=fire,
                                         get_execution=lambda execution_id: self.ledger[execution_id],
                                         _resolve_cron_enabled_toolsets=lambda job, cfg: [
                                             tool for tool in job['enabled_toolsets'] if tool != 'no_mcp'])
        self.firer, self.runner = fire, run_identified
        host_api = SimpleNamespace(current_cron_execution=self.execution.get, enter_cron_execution=enter)
        jobs = SimpleNamespace(is_job_runnable=lambda job: job.get('enabled', True) and not job.get('paused_at'),
                               _normalize_job_record=lambda job: {**job, 'skills': []})
        definition = SimpleNamespace(JOB_DEFINITION_FIELDS=FIELDS)
        self.enterContext(mock.patch.dict(sys.modules, {'cron': SimpleNamespace(jobs=jobs, job_definition=definition),
                                                       'cron.jobs': jobs, 'cron.job_definition': definition}))
        self.compat = self.enterContext(mock.patch.object(cron, '_host_modules', return_value=(
            self.scheduler, host_api, jobs, definition, self.gateway, None)))
        current, self.snapshot, self.uninstall = cron.install(host_api)
        self.addCleanup(self.uninstall)
        self.ledger, self.proofs = {}, {}
        # 保存适配器在运行体内观察到的证明，供独立的策略和持久层测试使用。
        self.handler = lambda name: api._package_module._handler(name, current, self.proofs.get)
        self.forward = self.enterContext(mock.patch.object(bridge, 'call_tool', new_callable=mock.AsyncMock,
                                                           return_value={'delivery': 'sent'}))

    def save(self, *jobs):
        cron_dir = self.host.home / 'cron'
        cron_dir.mkdir(exist_ok=True)
        (cron_dir / 'jobs.json').write_text(json.dumps({'jobs': list(jobs)}), encoding='utf-8')

    def grant(self, tools=TOOLS, **target):
        version = cron.manage(self.scope, 'preview', {'jobId': JOB_ID})['jobVersion']
        return cron.manage(self.scope, 'grant', {'jobId': JOB_ID, 'jobVersion': version, 'tools': tools,
                                                **{**TARGET, **target}})

    def patrol_payload(self):
        version = cron.manage(self.scope, 'preview', {'jobId': JOB_ID})['jobVersion']
        return {'jobId': JOB_ID, 'jobVersion': version, 'scope': 'patrol'}

    def bind(self, job=None, run=None, *, frozen=None, extra_prompt=None, **record):
        job = self.job if job is None else job
        run = run or Execution.execution_id
        record = {'source': 'builtin', 'scheduled_instant': Execution.scheduled_instant, **record, 'job_id': job['id']}
        self.ledger[run] = record

        def inside(*_args, **_options):
            execution = self.execution.get()
            self.proofs[execution] = self.snapshot(execution)
            return execution

        self.work = (inside, job if frozen is None else frozen, record, extra_prompt)
        execution = self.scheduler.run_one_job(dict(job, execution_id=run))
        self.assertIsNone(self.snapshot(execution))  # 调度退出后不再认可运行身份
        self.addCleanup(self.execution.reset, self.execution.set(execution))
        return execution

    async def call(self, name, args=None):
        return json.loads(await self.handler(name)(TARGET if args is None else args))

    async def test_default_denied_then_grant_and_revoke_with_no_chat(self):
        self.bind()
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_authorization_required')
        self.grant(['coder_read_output'])
        self.assertEqual(await self.call('coder_read_output'), {'delivery': 'sent'})
        used_scope = self.forward.await_args.args[0]
        self.assertEqual(used_scope.context, self.scope.context)
        self.assertTrue(used_scope.owner.startswith('hermes-cron:'))
        self.assertTrue(cron.manage(self.scope, 'revoke', {'jobId': JOB_ID})['revoked'])
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_authorization_required')
        self.forward.assert_awaited_once()

    async def test_definition_and_running_snapshot_must_both_match(self):
        self.grant()
        self.bind(dict(self.job, prompt='不同的运行快照'))
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_job_changed')
        self.bind(dict(self.job, repeat={'times': None, 'completed': 7}))
        self.save(dict(self.job, prompt='已改版本'))
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_job_changed')
        self.save(self.job)
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_authorization_required')
        self.grant()
        self.save(dict(self.job, enabled=False))
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_job_inactive')
        self.save(self.job)
        self.grant()
        self.save()
        self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_job_missing')
        self.save(dict(self.job, repeat={'times': None, 'completed': 9}))
        self.grant()
        self.assertEqual(await self.call('coder_read_output'), {'delivery': 'sent'})
        self.forward.assert_awaited_once()

    async def test_unverified_profile_platform_and_target_fail_closed(self):
        self.grant(['coder_send_task'])
        self.bind()
        for name, args, code in (
                ('coder_read_output', TARGET, 'cron_tool_denied'),
                ('coder_stop_session', TARGET, 'cron_tool_denied'),
                ('coder_upload_file', {}, 'cron_tool_denied'),
                ('coder_send_task', {**ARGS, 'slot': 4}, 'cron_target_denied'),
                ('coder_send_task', {**ARGS, 'inputMode': 'paste'}, 'cron_tool_denied')):
            with self.subTest(name=name, code=code):
                self.assertEqual((await self.call(name, args))['error']['code'], code)
        with mock.patch.object(self.host, 'owner', 'other-owner'):
            self.assertEqual((await self.call('coder_send_task', ARGS))['error']['code'], 'cron_run_unverified')
        with mock.patch.object(self.host, 'home', self.profile), mock.patch.object(self.host, 'profile', 'dev'):
            self.assertEqual((await self.call('coder_send_task', ARGS))['error']['code'], 'cron_run_unsupported')
        self.bind(source='direct')
        self.assertEqual((await self.call('coder_send_task', ARGS))['error']['code'], 'cron_run_unsupported')
        self.bind(scheduled_instant=None)
        self.assertEqual((await self.call('coder_send_task', ARGS))['error']['code'], 'cron_run_unsupported')
        self.forward.assert_not_awaited()

    async def test_missing_snapshot_and_cron_without_identity_never_use_chat(self):
        self.grant()
        self.bind()
        token = self.execution.set(replace(self.execution.get(), execution_id='2' * 32))
        try:
            self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_run_unverified')
        finally:
            self.execution.reset(token)
        token = self.execution.set(None)
        flag = self.cron_flag.set('1')
        chat = self.host.bind()
        try:
            result = json.loads(await self.handler('coder_read_output')(TARGET, conversation_id='trusted-chat'))
            self.assertEqual(result['error']['code'], 'owner_required')
        finally:
            self.host.unbind(chat)
            self.cron_flag.reset(flag)
            self.execution.reset(token)
        self.forward.assert_not_awaited()

    async def test_gateway_admission_must_match_the_same_process_fire(self):
        self.grant()
        for overrides in ({'frozen': {**self.job, 'prompt': '未授权的冻结快照'}},
                          {'job': {**self.job, 'deliver': 'telegram'}, 'frozen': self.job},
                          {'extra_prompt': '额外指令'}):
            with self.subTest(overrides=overrides):
                self.bind(**overrides)
                self.assertEqual((await self.call('coder_read_output'))['error']['code'], 'cron_run_unverified')
        self.forward.assert_not_awaited()

    async def test_nonlocal_or_dynamic_run_definitions_cannot_be_approved(self):
        for value in ({'deliver': 'origin'}, {'failure_deliver': 'telegram'}, {'skills': ['synthetic']},
                      {'manual_run_prompt': '临时指令', 'manual_run_at': 'now'},
                      {'workdir': '/tmp'}, {'enabled_toolsets': ['coder-pilot', 'terminal']},
                      {'enabled_toolsets': ['coder-pilot']}):
            self.save(dict(self.job, **value))
            with self.subTest(value=value), self.assertRaises(bridge.BridgeError) as failure:
                self.grant()
            self.assertEqual(failure.exception.code, 'cron_job_unsupported')
        self.forward.assert_not_awaited()

    async def test_unknown_is_not_resubmitted_after_new_execution(self):
        self.grant()
        self.bind()
        self.forward.side_effect = asyncio.CancelledError
        with self.assertRaises(asyncio.CancelledError):
            await self.call('coder_send_task', ARGS)
        first_scope, _, first_args = self.forward.await_args.args
        self.assertTrue(first_args['requestId'].startswith('cron-'))
        self.assertEqual(first_args['inputMode'], 'prompt')
        self.forward.side_effect = None
        self.bind(run='b' * 32, scheduled_instant='2026-12-18T01:00:00Z')
        replay = await self.call('coder_send_task', {**ARGS, 'requestId': 'different-id'})
        self.assertEqual((replay['delivery'], replay['code']), ('unknown', 'cron_not_replayed'))
        self.forward.assert_awaited_once()
        self.bind(run='c' * 32, scheduled_instant='2026-12-19T01:00:00Z')
        self.assertEqual(await self.call('coder_send_task', ARGS), {'delivery': 'sent'})
        self.assertNotEqual(first_scope.owner, self.forward.await_args.args[0].owner)

    async def test_busy_target_refuses_and_does_not_consume_occurrence(self):
        self.grant()
        self.bind()
        with cron._target_lock(tuple(TARGET.values())):
            self.assertEqual((await self.call('coder_send_task', ARGS))['error']['code'], 'cron_target_busy')
        self.assertEqual(await self.call('coder_send_task', ARGS), {'delivery': 'sent'})
        self.forward.assert_awaited_once()

    async def test_owner_route_rejects_anonymous_and_stale_grants(self):
        app = FastAPI()
        app.include_router(api.router, prefix='/api/plugins/coder-pilot')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                   base_url='http://test/api/plugins/coder-pilot') as client:
            self.host.authorized = False
            self.assertEqual((await client.post('cron/preview', json={'jobId': JOB_ID})).status_code, 401)
            self.assertFalse((self.host.home / '.coder-pilot-cron').exists())
            self.host.authorized = True
            preview = await client.post('cron/preview', json={'jobId': JOB_ID})
            self.assertEqual(preview.status_code, 200)
            self.assertEqual(preview.headers['cache-control'], 'no-store')
            payload = {'jobId': JOB_ID, 'jobVersion': preview.json()['jobVersion'], **TARGET, 'tools': TOOLS}
            self.save(dict(self.job, prompt='预览后发生修改'))
            self.assertEqual((await client.post('cron/grant', json=payload)).status_code, 409)
            self.save(self.job)
            self.assertEqual((await client.post('cron/grant', json={**payload, 'profile': 'dev'})).status_code, 400)
            self.assertEqual((await client.post('cron/grant', json=payload)).status_code, 200)
            self.assertEqual(len((await client.get('cron/grants')).json()['grants']), 1)
            self.assertTrue((await client.post('cron/revoke', json={'jobId': JOB_ID})).json()['revoked'])
        self.forward.assert_not_awaited()

    async def test_patrol_owner_api_grants_all_tools_and_revokes_current_run(self):
        self.bind()
        payload = self.patrol_payload()
        app = FastAPI()
        app.include_router(api.router, prefix='/api/plugins/coder-pilot')
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                   base_url='http://test/api/plugins/coder-pilot') as client:
            self.host.authorized = False
            self.assertEqual((await client.post('cron/grant', json=payload)).status_code, 401)
            self.host.authorized = True
            for invalid in ({'scope': 'patrol-read'}, {'scope': {}}, TARGET, {'profile': 'dev'},
                            {'tools': ['coder_read_output']}):
                with self.subTest(invalid=invalid):
                    self.assertEqual((await client.post('cron/grant', json={**payload, **invalid})).status_code, 400)
            grant = await client.post('cron/grant', json=payload)
            self.assertEqual(grant.status_code, 200)
            self.assertEqual(grant.json()['scope'], 'patrol')
            entry, = (await client.get('cron/grants')).json()['grants']
            self.assertEqual(entry['scope'], 'patrol')
            self.assertEqual(entry['tools'], sorted(PATROL_CALLS))
            self.assertTrue({'workspace', 'agent', 'slot'}.isdisjoint(entry))
            for name, args in [*PATROL_CALLS.items(), ('coder_start_session', OTHER_TARGET),
                               ('coder_send_task', {**ARGS, **OTHER_TARGET, 'requestId': 'another-request'})]:
                with self.subTest(tool=name):
                    self.assertEqual(await self.call(name, args), {'delivery': 'sent'})
                    used_scope, forwarded_name, forwarded_args = self.forward.await_args.args
                    self.assertEqual((used_scope.context, forwarded_name, forwarded_args), (self.scope.context, name, args))
            self.assertTrue((await client.post('cron/revoke', json={'jobId': JOB_ID})).json()['revoked'])
            self.assertEqual((await client.get('cron/grants')).json()['grants'], [])
            self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'],
                             'cron_authorization_required')
            self.assertEqual((await self.call('coder_stop_session', PATROL_CALLS['coder_stop_session']))['error']['code'],
                             'cron_authorization_required')
        self.assertEqual(self.forward.await_count, 13)

    async def test_patrol_requires_current_version_trusted_identity_and_profile(self):
        payload = self.patrol_payload()
        cron.manage(self.scope, 'grant', payload)
        self.bind()
        with mock.patch.object(self.host, 'home', self.profile), mock.patch.object(self.host, 'profile', 'dev'):
            self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'],
                             'cron_run_unsupported')
            self.save(self.job)
            self.bind(run='d' * 32)
            self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'],
                             'cron_authorization_required')
        self.bind()
        token = self.execution.set(replace(self.execution.get(), job_id='0123456789ac'))
        try:
            args = {'scope': 'all', 'job_id': JOB_ID}
            result = json.loads(await self.handler('coder_list_workspaces')(args, job_id=JOB_ID))
            self.assertEqual(result['error']['code'], 'cron_run_unverified')
        finally:
            self.execution.reset(token)
        token = self.execution.set(None)
        try:
            with mock.patch.dict(os.environ, {'HERMES_CRON_SESSION': '1', 'HERMES_SESSION_ACTOR_ID': self.host.owner,
                                              'HERMES_SESSION_PROFILE': 'default', 'HERMES_SESSION_PLATFORM': 'local'}):
                result = json.loads(await self.handler('coder_list_workspaces')(args, job_id=JOB_ID))
                self.assertEqual(result['error']['code'], 'owner_required')
        finally:
            self.execution.reset(token)
        self.bind(frozen={**self.job, 'prompt': '不同的冻结快照'})
        self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'], 'cron_run_unverified')
        before = self.bind()
        changed = {**self.job, 'prompt': '定义已变更'}
        self.save(changed)
        self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'], 'cron_job_changed')
        self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'], 'cron_authorization_required')
        with self.assertRaises(bridge.BridgeError) as stale:
            cron.manage(self.scope, 'grant', payload)
        self.assertEqual(stale.exception.code, 'cron_job_changed')
        cron.manage(self.scope, 'grant', self.patrol_payload())
        self.assertEqual(self.execution.get(), before)
        self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'], 'cron_job_changed')
        self.forward.assert_not_awaited()
        self.bind(changed, run='e' * 32)
        self.assertEqual(await self.call('coder_list_workspaces', {'scope': 'all'}), {'delivery': 'sent'})

    async def test_existing_sqlite_grant_migrates_as_single_target(self):
        directory = self.host.home / '.coder-pilot-cron'
        directory.mkdir(mode=0o700)
        path = directory / 'cron-authorization.sqlite3'
        path.touch(mode=0o600)
        version = self.patrol_payload()['jobVersion']
        with sqlite3.connect(path) as db:
            # 旧表没有 scope_type；升级不能扩大已授权的目标或工具。
            db.execute('''CREATE TABLE grants (job TEXT PRIMARY KEY, profile TEXT NOT NULL, principal TEXT NOT NULL,
                       revision TEXT NOT NULL, workspace TEXT NOT NULL, agent TEXT NOT NULL, slot INTEGER NOT NULL,
                       tools TEXT NOT NULL, grant_id TEXT NOT NULL, granted_at TEXT NOT NULL)''')
            db.execute('INSERT INTO grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                       (JOB_ID, self.scope.profile, self.scope.principal, version, *TARGET.values(),
                        json.dumps(['coder_read_output']), 'existing', '2026-12-01'))
        db.close()
        self.bind()
        entry, = cron.manage(self.scope, 'grants', {})['grants']
        self.assertEqual((entry['scope'], entry['tools']), ('single-target', ['coder_read_output']))
        self.assertEqual(await self.call('coder_read_output'), {'delivery': 'sent'})
        self.assertEqual((await self.call('coder_read_output', OTHER_TARGET))['error']['code'], 'cron_target_denied')
        self.assertEqual((await self.call('coder_list_workspaces', {'scope': 'all'}))['error']['code'], 'cron_tool_denied')
        self.forward.assert_awaited_once()

    async def test_uninstall_only_restores_after_last_profile(self):
        _current, _snapshot, second_uninstall = cron.install(SimpleNamespace(current_cron_execution=self.execution.get))
        self.addCleanup(second_uninstall)
        self.uninstall()
        self.assertIsNot(self.scheduler.run_one_job, self.firer)
        second_uninstall()
        self.assertIs(self.scheduler.run_one_job, self.firer)
        self.assertIs(self.gateway._run_identified, self.runner)
