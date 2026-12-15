import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AppError } from '../src/host/errors.ts'
import { CoderPty } from '../src/host/coder-pty.ts'
import { controlContext, owner, signal, target } from './fixtures/control-context.ts'
import { TEST_TOKEN } from './fixtures/mock-coder.ts'

test('DSH 默认允许直接发送，同一请求的并发调用只投递一次', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  assert(page.inputReady); assert.equal(page.control.hermesAllowed, true)
  const send = () => c.control.deliver(owner, target, 'request-01', 'task', 'implement the feature', page.nextCursor, signal())
  const results = await Promise.all([send(), send(), send()])
  assert(results.every(result => result.delivery === 'sent')); assert.deepEqual(results[0], results[1])
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(c.mock.messages.filter(frame => frame.data === 'implement the feature\r').length, 1)
  await assert.rejects(c.control.deliver(owner, target, 'request-01', 'task', 'different feature', page.nextCursor, signal()), /requestId/)
  assert.equal(results[0]?.taskStatus, 'untracked')
  assert.equal(c.broker.control().hermesAllowed, true)
})
test('不打开 UI 即可直接发送 hello 和中断', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  c.broker.close(c.ui.id)
  const sent = await c.control.deliver(owner, target, 'direct-hello', 'task', 'hello', page.nextCursor, signal())
  assert.equal(sent.delivery, 'sent')
  await c.control.read(owner, target, page.nextCursor, 16384, 1000, signal())
  let output = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const until = Date.now() + 3000
  while (!output.text.includes('hello') && Date.now() < until) {
    await c.control.read(owner, target, output.nextCursor, 16384, 1000, signal())
    output = await c.control.read(owner, target, undefined, 16384, 0, signal())
  }
  assert(output.text.includes('hello'))
  assert.equal((await c.control.deliver(owner, target, 'still-allowed', 'interrupt', '', undefined, signal())).delivery, 'sent')
  assert.equal(c.mock.messages.filter(frame => frame.data === 'hello\r').length, 1)
})
test('不同 Hermes 对话默认均可直接控制，无需选择对话', async t => {
  const c = await controlContext(); t.after(c.close)
  const other = 'other-conversation'
  const original = c.broker.control()
  for (const caller of [owner, other]) {
    const page = await c.control.read(caller, target, undefined, 1024, 0, signal())
    assert.equal(page.control.hermesAllowed, true)
    assert.equal((await c.control.deliver(caller, target, `direct-${caller}`, 'task', 'hello', page.nextCursor, signal())).delivery, 'sent')
    await c.control.read(caller, target, page.nextCursor, 1024, 1000, signal())
  }
  assert.deepEqual(c.broker.control(), original)
})
test('两个手动终端和 DSH 均可直接输入，关闭其中一个不影响其他入口', async t => {
  const c = await controlContext(); t.after(c.close)
  const second = await c.broker.open(target, false, false, 100, 30)
  assert(c.ui.writable && second.writable)
  await c.input('status\r')
  await c.broker.action({ id: second.id, seq: 1, action: 'input', data: 'status\r' })
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  assert.equal(page.control.hermesAllowed, true)
  assert.equal((await c.control.deliver(owner, target, 'after-human-input', 'task', 'hello', page.nextCursor, signal())).delivery, 'sent')
  c.broker.close(second.id)
  await c.input('status\r')
  assert.equal((await c.control.deliver(owner, target, 'after-human-close', 'interrupt', '', undefined, signal())).delivery, 'sent')
})
test('DSH 发送未结束时，另一对话和手动终端仍可直接输入', { timeout: 3000 }, async t => {
  const c = await controlContext(); t.after(c.close)
  const other = 'other-conversation'
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  await c.control.read(other, target, undefined, 1024, 0, signal())
  let finish!: () => void; let started!: () => void; let calls = 0
  const pending = new Promise<void>(resolve => { finish = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  t.mock.method(CoderPty.prototype, 'send', async () => { if (++calls === 1) { started(); await pending } })
  const delivery = c.control.deliver(owner, target, 'shared-direct', 'task', 'hello', page.nextCursor, signal())
  try {
    await entered
    const fresh = await c.control.read(other, target, undefined, 1024, 0, signal())
    const sent = await c.control.deliver(other, target, 'shared-other', 'task', 'status', fresh.inputCursor, signal())
    assert.equal(sent.delivery, 'sent')
    assert.equal((await c.input('y\r')).writable, true)
    assert.equal(calls, 3)
  } finally { finish() }
  assert.equal((await delivery).delivery, 'sent')
})
test('手动发送未结束时，DSH 和另一个手动终端仍可直接输入', { timeout: 3000 }, async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  const second = await c.broker.open(target, false, false, 100, 30)
  let finish!: () => void; let started!: () => void; let calls = 0
  const pending = new Promise<void>(resolve => { finish = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  t.mock.method(CoderPty.prototype, 'send', async () => { if (++calls === 1) { started(); await pending } })
  const input = c.input('status\r')
  try {
    await entered
    const fresh = await c.control.read(owner, target, undefined, 1024, 0, signal())
    const sent = await c.control.deliver(owner, target, 'human-shared', 'task', 'hello', fresh.inputCursor, signal())
    assert.equal(sent.delivery, 'sent')
    assert.equal((await c.broker.action({ id: second.id, seq: 1, action: 'input', data: 'status\r' })).writable, true)
    assert.equal(calls, 3)
  } finally { finish() }
  await input
})
test('断线重连后读取新屏幕即可发送，无需重新授权或取得控制', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  for (const socket of c.mock.sockets) socket.terminate()
  const until = Date.now() + 3000
  while ((await c.control.read(owner, target, undefined, 1024, 0, signal())).connected && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(c.broker.control().hermesAllowed, true)
  assert.equal((await c.control.deliver(owner, target, 'while-disconnected', 'interrupt', '', undefined, signal())).code, 'disconnected')
  let fresh = await c.control.read(owner, target, undefined, 1024, 0, signal())
  while ((!fresh.connected || !fresh.inputReady) && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 20))
    fresh = await c.control.read(owner, target, undefined, 1024, 0, signal())
  }
  assert(fresh.connected && fresh.inputReady); assert.notEqual(fresh.nextCursor, page.nextCursor)
  assert.equal(fresh.control.hermesAllowed, true)
  assert.equal((await c.control.deliver(owner, target, 'after-reconnect', 'task', 'hello', fresh.nextCursor, signal())).delivery, 'sent')
})
test('默认授权仍验证真实对话句柄归属和取消状态', async t => {
  const c = await controlContext(); t.after(c.close)
  const handle = await c.broker.open(target, true, false, 100, 30, owner)
  let attempted = false
  await assert.rejects(c.broker.sendModel(handle.id, 'forged-owner', '\x03', undefined, signal(), () => { attempted = true }), { code: 'wrong_owner' })
  const controller = new AbortController(); controller.abort()
  await assert.rejects(c.broker.sendModel(handle.id, owner, '\x03', undefined, controller.signal, () => { attempted = true }), { code: 'cancelled' })
  assert.equal(attempted, false)
  assert(!c.mock.messages.some(frame => frame.data))
})
test('unknown sends are retained and never replayed; single interrupt uses a separate id', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  let attempts = 0
  const mocked = t.mock.method(CoderPty.prototype, 'send', async () => { ++attempts; throw new AppError('input_unknown', 'synthetic lost ack', 409) })
  const first = await c.control.deliver(owner, target, 'unknown-1', 'task', 'do a single task', page.nextCursor, signal())
  const again = await c.control.deliver(owner, target, 'unknown-1', 'task', 'do a single task', page.nextCursor, signal())
  assert.equal(first.delivery, 'unknown'); assert.deepEqual(first, again); assert.equal(attempts, 1)
  mocked.mock.restore()
  const interrupt = await c.control.deliver(owner, target, 'interrupt-1', 'interrupt', '', undefined, signal())
  await c.control.deliver(owner, target, 'interrupt-1', 'interrupt', '', undefined, signal())
  assert.equal(interrupt.delivery, 'sent')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(c.mock.messages.filter(frame => frame.data === '\x03').length, 1)
})
test('stale output and approval menus prevent task submission', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  await c.input('confirm\r')
  let menu = await c.control.read(owner, target, undefined, 1024, 0, signal())
  const until = Date.now() + 3000
  while (!menu.text.includes('Allow fixture action?') && Date.now() < until) {
    await c.control.read(owner, target, menu.nextCursor, 1024, 1000, signal())
    menu = await c.control.read(owner, target, undefined, 1024, 0, signal())
  }
  assert(menu.text.includes('Allow fixture action?')); assert(!menu.inputReady)
  const stale = await c.control.deliver(owner, target, 'stale-001', 'task', 'a new task', page.nextCursor, signal())
  assert.equal(stale.code, 'stale_output')
  const blocked = await c.control.deliver(owner, target, 'menu-0001', 'task', 'a new task', menu.nextCursor, signal())
  assert.equal(blocked.delivery, 'not_sent'); assert.equal(blocked.code, 'input_not_ready')
  for (const text of ['y', 'no', '/exit', 'task\x03', 'task\rnext']) await assert.rejects(c.control.deliver(owner, target, 'invalid-1', 'task', text, menu.nextCursor, signal()), /普通任务/)
  assert(!c.mock.messages.some(frame => frame.data === 'a new task\r'))
})
test('logout invalidates leases and waiting reads without exposing credentials', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  const reading = c.control.read(owner, target, page.nextCursor, 1024, 10_000, signal())
  await new Promise(resolve => setImmediate(resolve)); await c.auth.logout()
  await assert.rejects(reading)
  await assert.rejects(c.control.deliver(owner, target, 'logout-01', 'interrupt', '', undefined, signal()), /登录/)
  assert(!JSON.stringify(page).includes(TEST_TOKEN))
})
test('explicit start creates only the requested slot without sending input', async t => {
  const c = await controlContext(); t.after(c.close)
  const second = { ...target, slot: 2 as const }
  const started = await c.control.start(owner, second, signal())
  assert(started.session.exists); assert.equal(started.session.slot, 2)
  assert.equal(started.session.control.hermesAllowed, true)
  await c.control.start(owner, second, signal())
  assert.equal(c.mock.commands.filter(command => command.includes('eval cc2')).length, 1)
  assert(!c.mock.messages.some(frame => frame.data))
})
test('cancellation after a write attempt records unknown instead of replaying on retry', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  const controller = new AbortController(); let attempts = 0
  t.mock.method(CoderPty.prototype, 'send', async () => { ++attempts; controller.abort() })
  const first = await c.control.deliver(owner, target, 'cancel-after', 'task', 'a single task', page.nextCursor, controller.signal)
  assert.equal(first.delivery, 'unknown')
  const again = await c.control.deliver(owner, target, 'cancel-after', 'task', 'a single task', page.nextCursor, signal())
  assert.deepEqual(again, first); assert.equal(attempts, 1)
})
test('取消请求不写入，租约过期后重新读取仍默认允许发送', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  const controller = new AbortController(); controller.abort()
  await assert.rejects(c.control.deliver(owner, target, 'cancel-01', 'task', 'do a task', page.nextCursor, controller.signal), /取消/)
  assert.equal(c.mock.messages.filter(frame => frame.data).length, 0)
  const now = Date.now(); const clock = t.mock.method(Date, 'now', () => now + 6 * 60_000)
  const next = await c.control.read(owner, target, undefined, 1024, 0, signal())
  clock.mock.restore()
  assert.equal(next.control.hermesAllowed, true)
  assert.equal((await c.control.deliver(owner, target, 'after-expiry', 'task', 'hello', next.nextCursor, signal())).delivery, 'sent')
})
