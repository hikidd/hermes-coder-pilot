import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CredentialRecord } from '../src/host/auth.ts'
import { Auth } from '../src/host/auth.ts'
import { TerminalBroker } from '../src/host/terminal-broker.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { createRoutes } from '../src/host/routes.ts'
import { SessionControl } from '../src/host/session-control.ts'
import { ROUTES } from '../src/shared/contracts.ts'
import { AGENT, WORKSPACE, startMock, TEST_TOKEN } from './fixtures/mock-coder.ts'
export async function setup(options: { probeCloses?: number } = {}) {
  const mock = await startMock(options); let record: CredentialRecord | undefined
  const auth = new Auth({ read: async () => record, write: async (url, token) => { record = { kind: 'grant', payload: { url, token } } }, delete: async () => { record = undefined } }, configDefaults())
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, configDefaults()), control = new SessionControl(auth, broker)
  return { mock, auth, broker, control, close: async () => { control.dispose(); broker.dispose(); auth.dispose(); await new Promise(resolve => setTimeout(resolve, 100)); await mock.close() } }
}
const target = { workspaceId: WORKSPACE, agentId: AGENT, slot: 1 as const }
test('nine slots are metadata only, no implicit attach or launch', async t => {
  const context = await setup(); t.after(context.close)
  const result = await context.broker.sessions(WORKSPACE, AGENT)
  assert.deepEqual(result.map(session => session.slot), [1, 2, 3, 4, 5, 6, 7, 8, 9]); assert.equal(result[0]?.title, '⏳ | 1 | 终端交互验证'); assert.equal(result.at(-1)?.exists, false)
  assert.equal(context.mock.commands.filter(command => command.includes('attach-session')).length, 0)
})
test('面板可启动并连接 cc9，同时拒绝 cc10', async t => {
  const context = await setup(); t.after(context.close)
  const route = createRoutes(context.auth, context.broker, context.control).find(route => route.path === ROUTES.open)!
  const open = (slot: number) => route.fetch(new Request(`http://dsh${ROUTES.open}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...target, slot, start: true }),
  }))
  assert.equal((await open(10)).status, 400)
  assert(!context.mock.commands.some(command => command.includes('attach-session')))
  const response = await open(9)
  assert.equal(response.status, 200)
  const handle = await response.json()
  assert.equal(handle.target.slot, 9)
  assert(context.mock.commands.some(command => /eval cc9\b/.test(command)))
  assert.equal((await context.broker.sessions(WORKSPACE, AGENT, true)).at(-1)?.exists, true)
})

test('多个终端共享连接并直接输入，各自序号和重复输入独立校验', async t => {
  const context = await setup(); t.after(context.close)
  const [first, second] = await Promise.all([1, 2].map(() => context.broker.open(target, false, false, 100, 30)))
  assert(first!.writable && second!.writable)
  await context.broker.action({ id: first!.id, seq: 1, action: 'input', data: 'confirm\r' })
  await context.broker.action({ id: first!.id, seq: 1, action: 'input', data: 'confirm\r' })
  await context.broker.action({ id: second!.id, seq: 1, action: 'input', data: 'y\r' })
  await context.broker.action({ id: first!.id, seq: 2, action: 'input', data: 'status\r' })
  await assert.rejects(context.broker.action({ id: second!.id, seq: 7, action: 'input', data: 'skip' }), /失步/)
  const readonly = await context.broker.open(target, true, false, 100, 30)
  assert.equal(readonly.writable, false)
  await assert.rejects(context.broker.action({ id: readonly.id, seq: 1, action: 'input', data: 'never' }), /只读/)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(context.mock.messages.filter(frame => frame.data === 'confirm\r').length, 1)
  assert.equal(context.mock.messages.filter(frame => frame.data === 'y\r').length, 1)
  assert.equal(context.mock.messages.filter(frame => frame.data === 'status\r').length, 1)
  assert(!context.mock.messages.some(frame => frame.data === 'never' || frame.data === 'skip'))
  assert.equal(context.mock.commands.filter(command => command.includes('attach-session')).length, 1)
})
test('stream bytes, resize, close/reopen, old login invalidation', async t => {
  const context = await setup(); t.after(context.close)
  const handle = await context.broker.open(target, false, false, 100, 30)
  const controller = new AbortController(); const response = context.broker.stream(handle.id, controller.signal); const reader = response.body!.getReader()
  const frames = new TextDecoder().decode((await reader.read()).value)
  assert(frames.includes('state')); controller.abort(); await reader.cancel()
  await context.broker.action({ id: handle.id, seq: 1, action: 'resize', cols: 120, rows: 40 })
  await context.broker.action({ id: handle.id, seq: 2, action: 'input', data: '\x03' })
  await new Promise(resolve => setTimeout(resolve, 20)); context.broker.close(handle.id)
  assert(!context.mock.messages.some(frame => frame.data?.includes('exit') || frame.data?.includes('\x04')))
  assert(context.mock.messages.some(frame => frame.width === 120 && frame.height === 40))
  assert.equal(context.mock.messages.filter(frame => frame.data === '\x03').length, 1)
  const reopened = await context.broker.open(target, false, false, 100, 30); assert.notEqual(reopened.id, handle.id)
  await context.auth.logout(); await assert.rejects(context.broker.action({ id: reopened.id, seq: 1, action: 'input', data: 'bad' }))
})
test('upstream loss reconnects without replaying confirmation or interrupt', async t => {
  const context = await setup(); t.after(context.close)
  const handle = await context.broker.open(target, false, false, 100, 30)
  await context.broker.action({ id: handle.id, seq: 1, action: 'input', data: 'y\r' })
  await context.broker.action({ id: handle.id, seq: 2, action: 'input', data: '\x03' })
  await new Promise(resolve => setTimeout(resolve, 20))
  for (const socket of context.mock.sockets) socket.terminate()
  await new Promise(resolve => setTimeout(resolve, 850))
  assert(context.mock.commands.filter(command => command.includes('attach-session')).length >= 2)
  assert.equal(context.mock.messages.filter(frame => frame.data === 'y\r').length, 1)
  assert.equal(context.mock.messages.filter(frame => frame.data === '\x03').length, 1)
})

test('exact routes, no token in public state, JSON-only posts, errors redacted', async t => {
  const context = await setup(); t.after(context.close)
  const routes = createRoutes(context.auth, context.broker, context.control)
  const state = await routes.find(route => route.path === ROUTES.state)!.fetch(new Request('http://dsh/api/coder.state'))
  assert(!(await state.text()).includes(TEST_TOKEN))
  const login = routes.find(route => route.path === ROUTES.login)!
  assert.deepEqual(login.methods, ['POST']); assert.equal(login.requestBody, 'buffered')
  assert.equal((await login.fetch(new Request('http://dsh/api/coder.login', { method: 'POST', body: '{}' }))).status, 415)
  const response = await login.fetch(new Request('http://dsh/api/coder.login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"url":"bad","token":"hidden"}' }))
  assert.equal(response.status, 400); assert(!(await response.text()).includes('hidden'))
})

test('premature metadata close retries once and shares the recovery; no attach or input', async t => {
  const context = await setup({ probeCloses: 1 }); t.after(context.close)
  const [first, second] = await Promise.all([context.broker.sessions(WORKSPACE, AGENT), context.broker.sessions(WORKSPACE, AGENT)])
  assert.equal(first[0]?.exists, true); assert.deepEqual(first, second)
  assert.equal(context.mock.commands.filter(command => command.includes('DSH_END_')).length, 2)
  assert.equal(context.mock.commands.filter(command => command.includes('attach-session')).length, 0)
  assert.equal(context.mock.messages.filter(frame => frame.data).length, 0)
})
test('persistent metadata close stops after one retry and still reports unknown, not missing slots', async t => {
  const context = await setup({ probeCloses: 5 }); t.after(context.close)
  await assert.rejects(context.broker.sessions(WORKSPACE, AGENT), /读取会话元数据时连接断开/)
  assert.equal(context.mock.commands.filter(command => command.includes('DSH_END_')).length, 2)
})
