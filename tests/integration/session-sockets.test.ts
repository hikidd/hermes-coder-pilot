import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Auth } from '../../src/host/auth.ts'
import { TerminalBroker } from '../../src/host/terminal-broker.ts'
import { configDefaults } from '../../src/host/session-discovery.ts'
import { AGENT, WORKSPACE, TEST_TOKEN, startMock } from '../fixtures/mock-coder.ts'

test('real isolated sockets: cc8 and cc9 on the named socket survive discovery, preview, attachment and exact cleanup', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-socket-resolution-'))
  const previous = process.env.TMUX_TMPDIR
  process.env.TMUX_TMPDIR = directory
  const tmux = (socket: string, ...args: string[]) => execFileSync('tmux', ['-L', socket, '-f', '/dev/null', ...args], { encoding: 'utf8' }).trim()
  let broker: TerminalBroker | undefined, explicit: TerminalBroker | undefined, auth: Auth | undefined, mock: Awaited<ReturnType<typeof startMock>> | undefined
  t.after(async () => {
    broker?.dispose(); explicit?.dispose(); auth?.dispose()
    await new Promise(resolve => setTimeout(resolve, 100))
    for (const socket of ['default', 'claude']) { try { tmux(socket, 'kill-server') } catch {} }
    await mock?.close()
    if (previous === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = previous
    await rm(directory, { recursive: true, force: true })
  })
  tmux('default', 'new-session', '-d', '-s', 'unrelated', 'sleep 120')
  for (const slot of [8, 9]) tmux('claude', 'new-session', '-d', '-s', `claude-${slot}`, '-n', `named-cc${slot}`, `printf '\\033[31misolated named socket cc${slot}\\033[0m\\n'; exec sleep 120`)
  const panePids = [8, 9].map(slot => tmux('claude', 'display-message', '-p', '-t', `=claude-${slot}:`, '#{pane_pid}'))
  mock = await startMock({ realPty: true, initReadChunkBytes: 1200 })
  const config = configDefaults()
  auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  broker = new TerminalBroker(auth, config)
  const sessions = await broker.sessions(WORKSPACE, AGENT)
  assert.deepEqual(sessions.filter(session => session.exists).map(session => session.slot), [8, 9])
  const previews = await broker.sessionPreviews(WORKSPACE, AGENT)
  assert.equal(previews.length, 2)
  assert(previews.every(preview => preview.text.includes(`isolated named socket cc${preview.slot}`)))
  assert.equal(mock.messages.length, 0)
  const handle = await broker.open({ workspaceId: WORKSPACE, agentId: AGENT, slot: 9 }, true, false, 100, 30)
  const waitForClients = async (value: string) => {
    const until = Date.now() + 5000
    while (tmux('claude', 'display-message', '-p', '-t', '=claude-9:', '#{session_attached}') !== value && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(tmux('claude', 'display-message', '-p', '-t', '=claude-9:', '#{session_attached}'), value)
  }
  await waitForClients('1')
  const until = Date.now() + 5000
  let snapshot = await broker.snapshot(handle.id)
  while (!snapshot.ansiText?.includes('isolated named socket cc9') && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 20))
    snapshot = await broker.snapshot(handle.id)
  }
  assert.match(snapshot.ansiText ?? '', /\x1b\[0;38;5;1misolated named socket cc9/)
  assert(snapshot.text.includes('isolated named socket cc9'))
  assert(!snapshot.text.includes('isolated named socket cc8'))
  // Let the authenticated client PID prefix reach the broker before closing.
  const reader = broker.stream(handle.id, new AbortController().signal).body!.getReader()
  await reader.read(); await reader.cancel()
  broker.close(handle.id); await waitForClients('0')
  assert.deepEqual([8, 9].map(slot => tmux('claude', 'display-message', '-p', '-t', `=claude-${slot}:`, '#{pane_pid}')), panePids)
  assert.equal(mock.messages.length, 0)
  tmux('default', 'new-session', '-d', '-s', 'claude-1', 'sleep 120')
  await assert.rejects(broker.sessions(WORKSPACE, AGENT, true), /两个 tmux socket/)
  explicit = new TerminalBroker(auth, configDefaults({ tmuxSocket: 'default' }))
  assert.deepEqual((await explicit.sessions(WORKSPACE, AGENT)).filter(session => session.exists).map(session => session.slot), [1])
  assert.equal(mock.commands.filter(command => command.includes('attach-session')).length, 1)
})
