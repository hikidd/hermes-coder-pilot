import { SLOTS } from '../src/shared/contracts.ts'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CoderApi } from '../src/host/coder-api.ts'
import { Auth } from '../src/host/auth.ts'
import { TerminalBroker } from '../src/host/terminal-broker.ts'
import { CoderPty, runProbe } from '../src/host/coder-pty.ts'
import { AppError } from '../src/host/errors.ts'
import { SessionDiscovery, configDefaults, parseSessions } from '../src/host/session-discovery.ts'
import type { Login } from '../src/host/auth.ts'
import { AGENT, WORKSPACE, startMock, TEST_TOKEN } from './fixtures/mock-coder.ts'
const nonce = 'aabbcc'
const frame = (id = nonce) => `DSH_BEGIN_${id}\n${SLOTS.map(slot => `${slot}|0|0|||`).join('\n')}\nDSH_END_${id}\n`
const command = `fixed synthetic probe DSH_END_${nonce}`
test('probe requests buffered; complete output followed immediately by normal close succeeds without input', async t => {
  const mock = await startMock({ probeFrames: id => [frame(id)] }); t.after(() => mock.close())
  const output = await runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, command, `DSH_END_${nonce}`)
  assert.equal(parseSessions(output, nonce).length, 9)
  assert.deepEqual(mock.ptyRequests, [{ agentId: AGENT, backendType: 'buffered' }])
  assert.equal(mock.commands.length, 1); assert.equal(mock.messages.length, 0)
})
test('probe preserves split UTF-8 and split end marker across individual WebSocket messages', async t => {
  const content = Buffer.from('环境启动提示\n' + frame())
  const mock = await startMock({ probeFrames: () => Array.from(content, byte => Buffer.from([byte])) }); t.after(() => mock.close())
  const output = await runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, command, `DSH_END_${nonce}`)
  assert.equal(output, content.toString('utf8').trimEnd()); assert.equal(parseSessions(output, nonce).length, 9)
})
test('partial output with a normal close remains an error without revealing output or close reason', async t => {
  const content = 'private-title-and-token\nDSH_BEGIN_aabbcc\n1|0|0|||\nDSH_END_aabb'
  const mock = await startMock({ probeFrames: () => [content] }); t.after(() => mock.close())
  await assert.rejects(runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, command, `DSH_END_${nonce}`), error => {
    assert(error instanceof AppError); assert.equal(error.code, 'probe_closed')
    assert(error.message.includes(`已接收 ${Buffer.byteLength(content)} 字节`)); assert.match(error.message, /未收到完整结束标记；WebSocket 1000/)
    for (const secret of ['private-title-and-token', 'synthetic probe finished', TEST_TOKEN, command, mock.url]) assert(!error.message.includes(secret))
    return true
  })
})
test('zero-output close is distinguishable from incomplete output', async t => {
  const mock = await startMock({ probeFrames: () => [] }); t.after(() => mock.close())
  await assert.rejects(runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, command, `DSH_END_${nonce}`), /未收到输出；WebSocket 1000/)
})
test('three concurrent agents are isolated: one partial probe cannot contaminate successful snapshots', async t => {
  const agents = [AGENT, randomUUID(), randomUUID()]
  const mock = await startMock({ agentIds: agents, probeFrames: (id, agent) => [agent === agents[1] ? `DSH_BEGIN_${id}\n1|0|0|||\n` : frame(id)] }); t.after(() => mock.close())
  const controller = new AbortController(); t.after(() => controller.abort())
  const login = { api: new CoderApi(mock.url, TEST_TOKEN), generation: 1, signal: controller.signal } as Login
  const discovery = new SessionDiscovery(configDefaults())
  const results = await Promise.allSettled(agents.map(agent => discovery.list(login, agent)))
  assert.deepEqual(results.map(value => value.status), ['fulfilled', 'rejected', 'fulfilled'])
  for (const index of [0, 2]) { const result = results[index]!; assert(result.status === 'fulfilled'); assert.equal(result.value.length, 9) }
  assert.equal(mock.ptyRequests.filter(value => value.agentId === agents[1]).length, 2, 'Only the existing single retry is allowed')
  assert(mock.ptyRequests.every(value => value.backendType === 'buffered')); assert.equal(mock.messages.length, 0)
})
test('in-flight probe cancellation settles promptly and closes its own socket', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  const controller = new AbortController()
  // Not a fixture probe, so this intentionally remains connected without the expected marker.
  const pending = runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, 'fixed pending synthetic command', 'never-emitted-marker', controller.signal)
  const rejected = assert.rejects(pending, error => error instanceof AppError && error.code === 'cancelled')
  const deadline = Date.now() + 1000
  while (mock.ptyRequests.length === 0 && Date.now() < deadline) await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(mock.ptyRequests.length, 1, 'Cancel a connected probe, not just its initial handshake')
  controller.abort(); await rejected
  assert.equal(mock.messages.length, 0)
})
test('interactive attachment does not force the probe backend', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  const pty = await CoderPty.open(new CoderApi(mock.url, TEST_TOKEN), { agentId: AGENT, command: 'fixed interactive fixture' }, () => {})
  t.after(() => pty.close())
  assert.deepEqual(mock.ptyRequests, [{ agentId: AGENT, backendType: null }])
})
test('probe output remains bounded even if an end marker is supplied after an oversized frame', async t => {
  const mock = await startMock({ probeFrames: () => ['x'.repeat(64 * 1024 + 1) + `DSH_END_${nonce}`] }); t.after(() => mock.close())
  await assert.rejects(runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, command, `DSH_END_${nonce}`), error => error instanceof AppError && error.code === 'probe_size')
})
test('already-cancelled probe never starts a remote command', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  const controller = new AbortController(); controller.abort()
  await assert.rejects(runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, command, `DSH_END_${nonce}`, controller.signal), error => error instanceof AppError && error.code === 'cancelled')
  assert.equal(mock.ptyRequests.length, 0)
})
test('timeout reports bounded progress and does not expose partial output', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pending = runProbe(new CoderApi(mock.url, TEST_TOKEN), AGENT, 'fixed pending synthetic command', 'never-emitted-marker')
  const rejected = assert.rejects(pending, error => {
    assert(error instanceof AppError); assert.equal(error.code, 'probe_timeout')
    assert.match(error.message, /已接收 \d+ 字节，但未收到完整结束标记/)
    assert(!error.message.includes('fixture')); assert(!error.message.includes(TEST_TOKEN))
    return true
  })
  const deadline = Date.now() + 1000
  while (mock.messages.length === 0 && mock.ptyRequests.length === 0 && Date.now() < deadline) await new Promise<void>(resolve => setImmediate(resolve))
  // Wait for the first fixture message, not for an arbitrary elapsed delay.
  await new Promise<void>(resolve => setImmediate(resolve))
  t.mock.timers.tick(12_000); await rejected
  await Promise.all([...mock.sockets].map(socket => new Promise<void>(resolve => { if (socket.readyState === socket.CLOSED) resolve(); else socket.once('close', () => resolve()) })))
  t.mock.timers.reset()
})

test('failed metadata reads retry once and a later fresh request recovers', async t => {
  let fail = true
  const mock = await startMock({ probeFrames: id => fail ? [] : [frame(id)] }); t.after(() => mock.close())
  const config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config); t.after(() => { broker.dispose(); auth.dispose() })
  await assert.rejects(broker.sessions(WORKSPACE, AGENT), error => error instanceof AppError && error.code === 'probe_closed' && /未收到输出；WebSocket 1000/.test(error.message))
  assert.equal(mock.commands.filter(command => command.includes('DSH_END_')).length, 2)
  fail = false
  assert.equal((await broker.sessions(WORKSPACE, AGENT, true)).length, 9)
  assert.equal(mock.commands.filter(command => command.includes('DSH_END_')).length, 3); assert.equal(mock.messages.length, 0)
})
test('concurrent and cached metadata reads share one probe', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  const controller = new AbortController(); t.after(() => controller.abort())
  const login = { api: new CoderApi(mock.url, TEST_TOKEN), generation: 1, signal: controller.signal } as Login
  const discovery = new SessionDiscovery(configDefaults())
  await Promise.all([discovery.list(login, AGENT), discovery.list(login, AGENT, true)])
  await discovery.list(login, AGENT)
  assert.equal(mock.ptyRequests.length, 1); assert.equal(mock.messages.length, 0)
})
test('websocket rejection reports a safe connection error', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  await assert.rejects(runProbe(new CoderApi(mock.url, 'private-test-token'), AGENT, 'private command', 'missing'), error => {
    assert(error instanceof AppError); assert.equal(error.code, 'pty_connect')
    for (const secret of ['private-test-token', 'private command', mock.url, 'Forbidden', 'Unauthorized']) assert(!error.message.includes(secret))
    return true
  })
})
