import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { Auth } from '../../src/host/auth.ts'
import { TerminalBroker } from '../../src/host/terminal-broker.ts'
import { configDefaults } from '../../src/host/session-discovery.ts'
import { AGENT, WORKSPACE, TEST_TOKEN, startMock } from '../fixtures/mock-coder.ts'

test('bounded real pane previews preserve PID, dimensions, input, and zero attachments', { skip: process.platform === 'win32', timeout: 20_000 }, async t => {
  const socket = `dsh-preview-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-1', '-x', '100', '-y', '30', 'python3', '-I', fileURLToPath(new URL('../fixtures/interactive.py', import.meta.url)))
  t.after(() => { try { tmux('kill-server') } catch {} })
  const before = tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}:#{pane_width}:#{pane_height}:#{session_attached}')
  const mock = await startMock({ realPty: true, initReadChunkBytes: 1200 }); t.after(() => mock.close())
  const config = configDefaults({ tmuxSocket: socket })
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config); t.after(() => { broker.dispose(); auth.dispose() })
  let snapshot = await broker.sessionPreviews(WORKSPACE, AGENT, true)
  const deadline = Date.now() + 3000
  while (!snapshot[0]?.text.includes('fixture>') && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 30)); snapshot = await broker.sessionPreviews(WORKSPACE, AGENT, true) }
  assert.equal(snapshot.length, 1); assert.match(snapshot[0]!.text, /fixture>/)
  assert(snapshot[0]!.directory.startsWith('/'))
  assert(Buffer.byteLength(snapshot[0]!.text) <= 3072)
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}:#{pane_width}:#{pane_height}:#{session_attached}'), before)
  assert.equal(mock.messages.length, 0)
  assert(mock.ptyRequests.every(request => request.backendType === 'buffered'))
  assert(!mock.commands.some(command => /attach-session|send-keys|resize/.test(command)))
})
