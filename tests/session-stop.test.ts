import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AppError } from '../src/host/errors.ts'
import { CoderPty } from '../src/host/coder-pty.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { killSessionCommand, parseKillSession, parseStopProbe, stopMode, stopProbeCommand } from '../src/host/session-stop.ts'
import { controlContext, owner, signal, target } from './fixtures/control-context.ts'

const frame = (nonce: string, value: string) => `\nDSH_STOP_${nonce}\n${value}\nDSH_STOP_END_${nonce}\n`
test('结束会话响应严格区分不存在、权限失败和格式错误，固定命令精确定位身份', () => {
  assert.equal(parseStopProbe(frame('abc', 'ABSENT'), 'abc'), undefined)
  const identity = { serverPid: 123, id: '$7', created: 1700000000 }
  assert.deepEqual(parseStopProbe(frame('abc', 'SESSION:123|$7|1700000000'), 'abc'), identity)
  for (const value of ['ERROR:tmux', '', 'SESSION:123|$7|NaN', 'ABSENT\nSESSION:123|$7|1']) assert.throws(() => parseStopProbe(frame('abc', value), 'abc'))
  assert.throws(() => parseStopProbe('ABSENT', 'abc'))
  const config = configDefaults({ tmuxSocket: 'test-only', sessionPrefix: 'test-' })
  const probe = stopProbeCommand(config, 3, 'abc'), kill = killSessionCommand(config, 3, identity, 'abc')
  assert(probe.includes('test-3')); assert(kill.includes('kill-session')); assert(kill.includes('$7')); assert(kill.includes('test-only'))
  assert(!kill.includes('kill-server')); assert(!/send-keys|exec cc|eval cc/.test(probe + kill))
  assert.throws(() => killSessionCommand(config, 3, { ...identity, id: 'claude-1; kill-server' }, 'abc'))
  assert.equal(stopMode(undefined), 'graceful'); assert.throws(() => stopMode('restart'))
  parseKillSession('\nDSH_KILL_abc\nSENT\nDSH_KILL_END_abc\n', 'abc')
  assert.throws(() => parseKillSession('\nDSH_KILL_abc\nCHANGED\nDSH_KILL_END_abc\n', 'abc'), { code: 'session_changed' })
})
test('正常退出固定发送一次 /exit，核对消失后关闭所有旧视图并允许重新启动', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  await c.control.read('another-conversation', target, undefined, 16384, 0, signal())
  const stop = () => c.control.stop(owner, target, 'graceful-stop', undefined, page.inputCursor, 1000, signal())
  const results = await Promise.all([stop(), stop(), stop()])
  assert(results.every(result => result.sessionState === 'stopped' && result.delivery === 'sent'), JSON.stringify(results))
  assert.deepEqual(results[0], results[1])
  assert.equal(c.mock.messages.filter(frame => frame.data === '/exit\r').length, 1)
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
  await assert.rejects(c.input('status\r'), { code: 'terminal_gone' })
  const sessions = await c.control.sessions(target.workspaceId, target.agentId, signal())
  assert.equal(sessions.sessions.find(session => session.slot === 1)?.exists, false)
  assert.equal((await stop()).sessionState, 'stopped')
  const restarted = await c.control.start(owner, target, signal())
  assert.equal(restarted.session.exists, true)
  assert.equal((await c.control.read('another-conversation', target, undefined, 16384, 0, signal())).connected, true)
  assert.equal((await stop()).sessionState, 'stopped')
  assert.equal((await c.control.sessions(target.workspaceId, target.agentId, signal())).sessions[0]?.exists, true, '旧请求不得结束重建后的同名会话')
})
test('正常退出未使会话消失时报告 running，不自动强制结束', async t => {
  const c = await controlContext({}, false, { exitBehavior: 'ignore' }); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const result = await c.control.stop(owner, target, 'graceful-ignored', 'graceful', page.inputCursor, 0, signal())
  assert.equal(result.delivery, 'sent'); assert.equal(result.sessionState, 'running'); assert.equal(result.code, 'session_still_running')
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
})
test('过期观察和菜单阻止正常退出，force 可独立于模型 PTY 精确结束', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  await c.input('confirm\r')
  let menu = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const until = Date.now() + 3000
  while (menu.input.kind !== 'menu' && Date.now() < until) {
    await c.control.read(owner, target, menu.nextCursor, 16384, 500, signal())
    menu = await c.control.read(owner, target, undefined, 16384, 0, signal())
  }
  assert.equal(menu.input.kind, 'menu')
  assert.equal((await c.control.stop(owner, target, 'stop-stale-cursor', 'graceful', page.inputCursor, 0, signal())).code, 'stale_output')
  assert.equal((await c.control.stop(owner, target, 'stop-menu', 'graceful', menu.inputCursor, 0, signal())).code, 'input_not_ready')
  assert(!c.mock.messages.some(frame => frame.data === '/exit\r'))
  c.control.clear(); c.broker.close(c.ui.id)
  const result = await c.control.stop(owner, target, 'stop-menu-force', 'force', undefined, 1000, signal())
  assert.equal(result.sessionState, 'stopped'); assert.equal(result.delivery, 'sent')
  assert.equal(c.mock.commands.filter(command => command.includes('kill-session')).length, 1)
})
test('会话已不存在时不附着、不发送或启动；无效模式、目标、请求和取消不执行结束命令', async t => {
  const c = await controlContext(); t.after(c.close)
  const missing = { ...target, slot: 2 as const }
  const result = await c.control.stop(owner, missing, 'stop-missing', 'graceful', undefined, 0, signal())
  assert.equal(result.sessionState, 'stopped'); assert.equal(result.delivery, 'not_sent')
  for (const mode of ['restart', true, null]) await assert.rejects(c.control.stop(owner, target, 'stop-invalid', mode, undefined, 0, signal()))
  await assert.rejects(c.control.stop('', target, 'stop-no-owner', 'force', undefined, 0, signal()), { code: 'owner_required' })
  await assert.rejects(c.control.stop(owner, target, 'short', 'force', undefined, 0, signal()), { code: 'invalid_request' })
  const cancelled = new AbortController(); cancelled.abort()
  await assert.rejects(c.control.stop(owner, target, 'stop-cancelled', 'force', undefined, 0, cancelled.signal), { code: 'cancelled' })
  const wrongTarget = await c.control.stop(owner, { ...target, agentId: '44444444-4444-4444-8444-444444444444' }, 'stop-wrong-agent', 'force', undefined, 0, signal())
  assert.equal(wrongTarget.delivery, 'not_sent')
  assert(!c.mock.commands.some(command => /kill-session|eval cc2/.test(command)))
  assert(!c.mock.messages.some(frame => frame.data))
})
test('会话探测失败不能报告 stopped，未执行结束命令', async t => {
  const c = await controlContext({}, false, { stopProbeFrames: nonce => [frame(nonce, 'ERROR:tmux')] }); t.after(c.close)
  const result = await c.control.stop(owner, target, 'stop-probe-error', 'force', undefined, 0, signal())
  assert.equal(result.delivery, 'not_sent'); assert.equal(result.sessionState, 'unknown'); assert.equal(result.code, 'tmux_unavailable')
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
})
test('退出发送结果未知且会话仍存在时不重放，相同 requestId 不能升级 force', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  let attempts = 0
  t.mock.method(CoderPty.prototype, 'send', async () => { ++attempts; throw new AppError('input_unknown', 'synthetic lost ack', 409) })
  const stop = () => c.control.stop(owner, target, 'unknown-stop', 'graceful', page.inputCursor, 0, signal())
  const first = await stop(), second = await stop()
  assert.equal(first.delivery, 'unknown'); assert.equal(first.sessionState, 'unknown'); assert.deepEqual(first, second); assert.equal(attempts, 1)
  await assert.rejects(c.control.stop(owner, target, 'unknown-stop', 'force', undefined, 0, signal()), { code: 'request_conflict' })
})
test('结束过程中拒绝该槽位的其他写入和新连接，其他槽位保持可用', { timeout: 5000 }, async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const other = { ...target, slot: 2 as const }
  await c.control.start(owner, other, signal())
  const otherPage = await c.control.read(owner, other, undefined, 16384, 0, signal())
  let entered!: () => void; let finish!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  const pending = new Promise<void>(resolve => { finish = resolve })
  const original = CoderPty.open
  let held = false
  t.mock.method(CoderPty, 'open', async (...args: Parameters<typeof CoderPty.open>) => {
    if (!held && args[1].command.includes('DSH_STOP_END_')) { held = true; entered(); await pending }
    return original.apply(CoderPty, args)
  })
  const stopping = c.control.stop(owner, target, 'stop-concurrent', 'force', undefined, 1000, signal())
  try {
    await started
    await assert.rejects(c.input('status\r'), { code: 'stop_in_progress' })
    await assert.rejects(c.broker.open(target, false, true, 100, 30), { code: 'stop_in_progress' })
    const task = await c.control.deliver(owner, target, 'task-during-stop', 'task', 'hello', page.inputCursor, signal())
    assert.equal(task.code, 'stop_in_progress'); assert.equal(task.delivery, 'not_sent')
    const second = await c.control.stop('another-conversation', target, 'other-stop-request', 'force', undefined, 0, signal())
    assert.equal(second.code, 'stop_in_progress'); assert.equal(second.delivery, 'not_sent')
    const otherTask = await c.control.deliver(owner, other, 'other-slot-task', 'task', 'status', otherPage.inputCursor, signal())
    assert.equal(otherTask.delivery, 'sent')
  } finally { finish() }
  assert.equal((await stopping).sessionState, 'stopped')
  assert.equal((await c.control.read(owner, other, undefined, 16384, 0, signal())).connected, true)
})
test('退出回执丢失但远端已经消失时可确认 stopped，不重复发送', async t => {
  let probes = 0
  const c = await controlContext({}, false, { stopProbeFrames: nonce => [frame(nonce, ++probes === 1 ? 'SESSION:23456|$1|1700000000' : 'ABSENT')] }); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  let attempts = 0
  t.mock.method(CoderPty.prototype, 'send', async () => { ++attempts; throw new AppError('input_unknown', 'synthetic lost ack', 409) })
  const result = await c.control.stop(owner, target, 'stop-confirm-lost-ack', 'graceful', page.inputCursor, 0, signal())
  assert.equal(result.sessionState, 'stopped'); assert.equal(attempts, 1)
})
test('退出发送后取消记录 unknown，同一请求不重放，退出登录后不再执行', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const controller = new AbortController(); let attempts = 0
  t.mock.method(CoderPty.prototype, 'send', async () => { ++attempts; controller.abort() })
  const first = await c.control.stop(owner, target, 'stop-abort-after', 'graceful', page.inputCursor, 1000, controller.signal)
  assert.equal(first.delivery, 'unknown'); assert.equal(first.sessionState, 'unknown')
  const again = await c.control.stop(owner, target, 'stop-abort-after', 'graceful', page.inputCursor, 1000, signal())
  assert.deepEqual(first, again); assert.equal(attempts, 1)
  await c.auth.logout()
  await assert.rejects(c.control.stop(owner, target, 'stop-after-logout', 'force', undefined, 0, signal()), /登录/)
})
test('退出后同名槽位被替换，返回 running 并停止后续操作', async t => {
  let probes = 0
  const c = await controlContext({}, false, { stopProbeFrames: nonce => [frame(nonce, `SESSION:23456|$${++probes === 1 ? 1 : 99}|1700000000`)] }); t.after(c.close)
  const result = await c.control.stop(owner, target, 'stop-replaced', 'force', undefined, 1000, signal())
  assert.equal(result.sessionState, 'running'); assert.equal(result.code, 'session_replaced')
  assert.equal(c.mock.commands.filter(command => command.includes('kill-session')).length, 1)
})
