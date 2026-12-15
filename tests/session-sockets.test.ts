import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Auth } from '../src/host/auth.ts'
import { TerminalBroker } from '../src/host/terminal-broker.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { parseAttachmentSocket, parseSocket, socketCommand, SessionSockets } from '../src/host/session-sockets.ts'
import { initPacket } from './fixtures/coder-init.ts'
import { AGENT, WORKSPACE, TEST_TOKEN, startMock } from './fixtures/mock-coder.ts'
const wrap = (body: string) => `noise\nDSH_SOCKET_abc\n${body}\nDSH_SOCKET_END_abc\n`

test('socket frames accept only exact known sockets and distinguish absence, permissions and ambiguity', () => {
  assert.equal(parseSocket(wrap('SOCKET:default'), 'abc'), 'default')
  assert.equal(parseSocket(wrap('SOCKET:claude'), 'abc'), 'claude')
  assert.throws(() => parseSocket(wrap('ERROR:ambiguous'), 'abc'), /两个 tmux socket/)
  assert.throws(() => parseSocket(wrap('ERROR:permission'), 'abc'), /无权/)
  assert.throws(() => parseSocket(wrap('ERROR:no_tmux'), 'abc'), /未安装/)
  for (const body of ['', 'SOCKET:other', 'SOCKET:claude\nSOCKET:default', 'SOCKET:claude;echo secret']) assert.throws(() => parseSocket(wrap(body), 'abc'))
  assert.throws(() => parseSocket('DSH_SOCKET_abc\nSOCKET:claude', 'abc'))
})
test('启动器连接的 socket 只接受唯一且完整的身份结果', () => {
  const wrap = (body: string) => `DSH_ATTACHED_abc\n${body}\nDSH_ATTACHED_END_abc`
  assert.equal(parseAttachmentSocket(wrap('SOCKET:claude'), 'abc'), 'claude')
  for (const body of ['', 'ERROR:tmux', 'SOCKET:claude\nERROR:tmux', 'SOCKET:default\nSOCKET:claude', 'SOCKET:other']) assert.throws(() => parseAttachmentSocket(wrap(body), 'abc'))
  assert.throws(() => parseAttachmentSocket('DSH_ATTACHED_abc\nSOCKET:claude', 'abc'))
})
test('socket resolution uses a separate short read-only command without enlarging the metadata packet', () => {
  const command = socketCommand(configDefaults(), 'a'.repeat(32))
  assert(initPacket(command).length - 2 < 1200)
  assert(command.includes('default claude')); assert(command.includes('^claude-[1-5]$'))
  assert(!/attach-session|capture-pane|send-keys|new-session|resize|kill-|exec cc/.test(command))
})
for (const socket of ['default', 'claude'] as const) test(`${socket} socket is shared by discovery, previews, attachment and cleanup`, async t => {
  const mock = await startMock({ tmuxSockets: [socket] }), config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config)
  t.after(async () => { broker.dispose(); auth.dispose(); await new Promise(resolve => setTimeout(resolve, 30)); await mock.close() })
  assert((await broker.sessions(WORKSPACE, AGENT))[0]?.exists)
  assert((await broker.sessionPreviews(WORKSPACE, AGENT))[0]?.text)
  const handle = await broker.open({ workspaceId: WORKSPACE, agentId: AGENT, slot: 1 }, true, false, 100, 30)
  await new Promise(resolve => setImmediate(resolve)); broker.close(handle.id)
  const until = Date.now() + 2000
  while (!mock.commands.some(command => command.includes('DSH_CLEAN_')) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 10))
  for (const marker of ['DSH_END_', 'capture-pane', 'attach-session', 'DSH_CLEAN_']) {
    const command = mock.commands.find(command => command.includes(marker))
    assert(command, marker)
    const shell = command.replaceAll(`'"'"'`, "'")
    if (marker === 'DSH_CLEAN_') {
      assert(shell.includes('for socket in default claude'))
      assert(shell.includes('detach-client'))
      assert(!shell.includes('kill-session'))
    } else assert(shell.includes(`-L '${socket}'`), `${marker} must retain socket ${socket}`)
  }
  assert.equal(mock.commands.filter(command => command.includes('DSH_SOCKET_END_')).length, 1)
  assert.equal(mock.messages.length, 0, 'Metadata and a read-only attachment never send input')
})
test('ambiguous sockets stop before attaching or reading an arbitrary screen', async t => {
  const mock = await startMock({ tmuxSockets: ['default', 'claude'] }), config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config)
  t.after(async () => { broker.dispose(); auth.dispose(); await mock.close() })
  await assert.rejects(broker.open({ workspaceId: WORKSPACE, agentId: AGENT, slot: 1 }, true, false, 100, 30), /两个 tmux socket/)
  assert.equal(mock.commands.length, 1); assert(!mock.commands[0]!.includes('attach-session'))
})
test('explicit socket configuration bypasses auto detection and cache separates agents', async t => {
  const second = randomUUID(), mock = await startMock({ agentIds: [AGENT, second] }), config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  t.after(async () => { auth.dispose(); await mock.close() })
  const resolver = new SessionSockets(config), login = auth.require()
  const a = resolver.resolve(login, AGENT), b = resolver.resolve(login, AGENT, true)
  assert.equal(a, b); assert.equal((await a).tmuxSocket, 'default')
  await resolver.resolve(login, AGENT); assert.equal(mock.commands.length, 1)
  await resolver.resolve(login, second); assert.equal(mock.commands.length, 2)
  await resolver.resolve(login, AGENT, true); assert.equal(mock.commands.length, 3)
  assert.equal((await new SessionSockets(configDefaults({ tmuxSocket: 'admin-selected' })).resolve(login, AGENT)).tmuxSocket, 'admin-selected')
  assert.equal(mock.commands.length, 3)
})
test('Hermes 已打开的终端可同时手动打开，socket 刷新变化不阻止共享原连接', async t => {
  const sockets: ('default' | 'claude')[] = ['claude']
  const mock = await startMock({ tmuxSockets: sockets }), config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config), target = { workspaceId: WORKSPACE, agentId: AGENT, slot: 1 as const }
  t.after(async () => { broker.dispose(); auth.dispose(); await new Promise(resolve => setTimeout(resolve, 30)); await mock.close() })
  const model = await broker.open(target, true, false, 100, 30, 'hermes-test')
  sockets[0] = 'default'; await broker.sessions(WORKSPACE, AGENT, true)
  const manual = await broker.open(target, false, false, 100, 30)
  assert.equal(manual.writable, true)
  assert.equal(mock.commands.filter(command => command.includes('attach-session')).length, 1)
  assert(mock.commands.find(command => command.includes('attach-session'))!.replaceAll(`'"'"'`, "'").includes("-L 'claude'"))
  await broker.action({ id: manual.id, seq: 1, action: 'input', data: 'y\r' })
  await broker.sendModel(model.id, 'hermes-test', '\x03', undefined, new AbortController().signal, () => {})
  broker.close(manual.id)
  assert.equal((await broker.readModel(model.id, 'hermes-test')).connected, true)
  broker.close(model.id)
  await broker.open(target, false, false, 100, 30)
  const commands = mock.commands.filter(command => command.includes('attach-session'))
  assert.equal(commands.length, 2)
  assert(commands[1]!.replaceAll(`'"'"'`, "'").includes("-L 'default'"))
})
