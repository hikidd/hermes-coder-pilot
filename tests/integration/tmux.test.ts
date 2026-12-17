import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { CoderApi } from '../../src/host/coder-api.ts'
import { runProbe } from '../../src/host/coder-pty.ts'
import { parseSessions, quote } from '../../src/host/session-discovery.ts'
import { Auth } from '../../src/host/auth.ts'
import { TerminalBroker } from '../../src/host/terminal-broker.ts'
import { configDefaults } from '../../src/host/session-discovery.ts'
import { AGENT, WORKSPACE, TEST_TOKEN, startMock } from '../fixtures/mock-coder.ts'
import { SLOTS, type TerminalFrame } from '../../src/shared/contracts.ts'
test('real isolated tmux: same process, approval/rejection, interrupt, resize, detach, reopen', { skip: process.platform === 'win32', timeout: 45_000 }, async t => {
  const socket = `dsh-coder-test-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-1', '-n', '真实测试标题', 'python3', '-I', fileURLToPath(new URL('../fixtures/interactive.py', import.meta.url)))
  t.after(() => { try { tmux('kill-server') } catch {} })
  const pid = tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}')
  const mock = await startMock({ realPty: true }); t.after(() => mock.close())
  const config = configDefaults({ tmuxSocket: socket })
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config); t.after(() => { broker.dispose(); auth.dispose() })
  const target = { workspaceId: WORKSPACE, agentId: AGENT, slot: 1 as const }
  const sessions = await broker.sessions(WORKSPACE, AGENT); assert.equal(sessions[0]?.title, '真实测试标题'); assert.equal(sessions[1]?.exists, false)
  let handle = await broker.open(target, false, false, 100, 30)
  let controller = new AbortController(); let output = ''; let reading: Promise<void> | undefined
  const startStream = () => {
    const reader = broker.stream(handle.id, controller.signal).body!.getReader()
    reading = (async () => { let buffer = ''; try { for (;;) { const chunk = await reader.read(); if (chunk.done) return; buffer += new TextDecoder().decode(chunk.value); let i: number; while ((i = buffer.indexOf('\n')) >= 0) { const line = buffer.slice(0, i); buffer = buffer.slice(i + 1); const frame = JSON.parse(line) as TerminalFrame; if (frame.type === 'output') output += Buffer.from(frame.data, 'base64').toString('utf8') } } } finally { reader.releaseLock() } })()
  }
  startStream()
  const waitFor = async (text: string) => { const until = Date.now() + 7000; while (!output.includes(text) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25)); assert(output.includes(text), `Missing ${text}: ${JSON.stringify(output.slice(-1500))}`) }
  await waitFor('fixture>')
  await broker.action({ id: handle.id, seq: 1, action: 'input', data: 'confirm\r' }); await waitFor('Allow fixture action?')
  await broker.action({ id: handle.id, seq: 2, action: 'input', data: 'y\r' }); await waitFor('APPROVED')
  await broker.action({ id: handle.id, seq: 3, action: 'input', data: 'confirm\r' })
  await broker.action({ id: handle.id, seq: 4, action: 'input', data: 'n\r' }); await waitFor('REJECTED')
  await broker.action({ id: handle.id, seq: 5, action: 'input', data: 'long\r' }); await waitFor('WORKING')
  await broker.action({ id: handle.id, seq: 6, action: 'input', data: '\x03' }); await waitFor('INTERRUPTED_SESSION_PRESERVED')
  await broker.action({ id: handle.id, seq: 7, action: 'resize', cols: 115, rows: 35 })
  controller.abort(); await reading; broker.close(handle.id)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{session_attached}'), '0', 'Closing must detach only our tmux client')
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}'), pid)
  handle = await broker.open(target, false, false, 100, 30); output = ''; controller = new AbortController(); startStream()
  await broker.action({ id: handle.id, seq: 1, action: 'input', data: 'status\r' }); await waitFor(`FIXTURE_PID=${pid}`)
  controller.abort(); await reading; broker.close(handle.id)
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{session_attached}'), '0')
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}'), pid)
  assert(!mock.messages.some(frame => frame.data?.includes('\x04') || frame.data === 'exit\r'))
})

test('real isolated PTY: repeated concurrent short commands drain output before close', { skip: process.platform === 'win32', timeout: 20_000 }, async t => {
  const mock = await startMock({ realPty: true }); t.after(() => mock.close())
  const api = new CoderApi(mock.url, TEST_TOKEN)
  for (let batch = 0; batch < 8; batch++) {
    await Promise.all([0, 1, 2].map(async index => {
      const nonce = randomUUID().replaceAll('-', '')
      const frame = `DSH_BEGIN_${nonce}\n${SLOTS.map(slot => `${slot}|0|0|||`).join('\n')}\nDSH_END_${nonce}\n`
      const command = `printf '%s' ${quote(frame)}`
      const output = await runProbe(api, AGENT, command, `DSH_END_${nonce}`)
      assert.equal(parseSessions(output, nonce).length, 9, `Batch ${batch}, probe ${index}`)
    }))
  }
  assert.equal(mock.ptyRequests.length, 24)
  assert(mock.ptyRequests.every(request => request.backendType === 'buffered'))
  assert.equal(mock.messages.length, 0, 'Metadata probes must not send input')
})

test('compact metadata query equals legacy query across nine real isolated sessions after modeled init fragmentation', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const { legacyDiscoveryCommand } = await import('../fixtures/legacy-discovery.ts')
  const { initPacket } = await import('../fixtures/coder-init.ts')
  const { discoveryCommand } = await import('../../src/host/session-discovery.ts')
  const socket = `dsh-init-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-10', '-n', 'Not cc1', 'sleep 60')
  t.after(() => { try { tmux('kill-server') } catch {} })
  const config = configDefaults({ tmuxSocket: socket })
  let nonce = randomUUID().replaceAll('-', '')
  assert(parseSessions(execFileSync('sh', ['-c', discoveryCommand(config, nonce)], { encoding: 'utf8' }), nonce).every(session => !session.exists), 'Exact names must not match claude-10')
  for (const slot of SLOTS) tmux('new-session', '-d', '-s', `claude-${slot}`, '-n', `标题 ${slot} | 边界`, 'sleep 60')
  const pids = SLOTS.map(slot => tmux('display-message', '-p', '-t', `=claude-${slot}:`, '#{pane_pid}'))
  const expected = parseSessions(execFileSync('sh', ['-c', legacyDiscoveryCommand(config, nonce)], { encoding: 'utf8' }), nonce)
  const mock = await startMock({ realPty: true, initReadChunkBytes: 1200 }); t.after(() => mock.close())
  const api = new CoderApi(mock.url, TEST_TOKEN)
  await assert.rejects(runProbe(api, AGENT, legacyDiscoveryCommand(config, nonce), `DSH_END_${nonce}`), /未收到输出；WebSocket 1000/)
  for (let batch = 0; batch < 4; batch++) await Promise.all([0, 1, 2].map(async () => {
    const id = randomUUID().replaceAll('-', ''), command = discoveryCommand(config, id)
    assert(initPacket(command).length - 2 < 1200)
    const output = await runProbe(api, AGENT, command, `DSH_END_${id}`)
    const sessions = parseSessions(output, id)
    assert.deepEqual(sessions, expected)
    assert.deepEqual(sessions.filter(session => session.exists).map(session => session.slot), [1, 2, 3, 4, 5, 6, 7, 8, 9])
  }))
  assert.equal(mock.messages.length, 0)
  assert(!mock.commands.some(command => /attach-session|send-keys|capture-pane/.test(command)))
  assert.deepEqual(SLOTS.map(slot => tmux('display-message', '-p', '-t', `=claude-${slot}:`, '#{pane_pid}')), pids)
  assert(SLOTS.every(slot => tmux('display-message', '-p', '-t', `=claude-${slot}:`, '#{session_attached}') === '0'))
})
