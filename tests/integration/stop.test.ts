import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { controlContext, owner, signal, target } from '../fixtures/control-context.ts'
import { configDefaults } from '../../src/host/session-discovery.ts'
import { killSessionCommand, parseKillSession, parseStopProbe, stopProbeCommand } from '../../src/host/session-stop.ts'

test('真实隔离 tmux：正常退出确认消失、旧连接释放、同名会话可重新连接且旧请求不重放', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const socket = `dsh-stop-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  const launch = () => tmux('new-session', '-d', '-s', 'claude-1', 'python3', '-I', fileURLToPath(new URL('../fixtures/interactive.py', import.meta.url)))
  launch(); tmux('new-session', '-d', '-s', 'claude-2', 'sleep 600')
  t.after(() => { try { tmux('kill-server') } catch {} })
  const otherPid = tmux('display-message', '-p', '-t', '=claude-2:', '#{pane_pid}')
  const c = await controlContext({ tmuxSocket: socket }, true); t.after(c.close)
  const ready = async () => {
    let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
    const until = Date.now() + 5000
    while (!page.inputReady && Date.now() < until) {
      await c.control.read(owner, target, page.nextCursor, 16384, 500, signal())
      page = await c.control.read(owner, target, undefined, 16384, 0, signal())
    }
    assert(page.inputReady, page.text); return page
  }
  const page = await ready()
  const result = await c.control.stop(owner, target, 'real-graceful-stop', 'graceful', page.inputCursor, 3000, signal())
  assert.equal(result.sessionState, 'stopped', JSON.stringify(result)); assert.equal(result.delivery, 'sent')
  assert.throws(() => tmux('has-session', '-t', '=claude-1'))
  assert.equal(tmux('display-message', '-p', '-t', '=claude-2:', '#{pane_pid}'), otherPid)
  await assert.rejects(c.input('status\r'), { code: 'terminal_gone' })
  assert(!c.mock.commands.some(command => /kill-session|eval cc/.test(command)))
  launch(); await ready()
  assert.equal((await c.control.stop(owner, target, 'real-graceful-stop', 'graceful', page.inputCursor, 3000, signal())).sessionState, 'stopped')
  tmux('has-session', '-t', '=claude-1')
  assert.equal(c.mock.messages.filter(frame => frame.data === '/exit\r').length, 1)
})
test('真实隔离 tmux：强制结束只影响目标 socket 的精确槽位，无模型连接也能关闭', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const socket = `dsh-force-${randomUUID()}`, otherSocket = `dsh-preserve-${randomUUID()}`
  const tmux = (name: string, ...args: string[]) => execFileSync('tmux', ['-L', name, ...args], { encoding: 'utf8' }).trim()
  for (const session of ['claude-1', 'claude-2', 'claude-10']) tmux(socket, 'new-session', '-d', '-s', session, 'sleep 600')
  tmux(otherSocket, 'new-session', '-d', '-s', 'claude-1', 'sleep 600')
  t.after(() => { for (const name of [socket, otherSocket]) try { tmux(name, 'kill-server') } catch {} })
  const retained = ['claude-2', 'claude-10'].map(name => tmux(socket, 'display-message', '-p', '-t', `=${name}:`, '#{pane_pid}'))
  const otherPid = tmux(otherSocket, 'display-message', '-p', '-t', '=claude-1:', '#{pane_pid}')
  const c = await controlContext({ tmuxSocket: socket }, true); t.after(c.close)
  c.broker.close(c.ui.id)
  const result = await c.control.stop(owner, target, 'real-force-stop', 'force', undefined, 1000, signal())
  assert.equal(result.sessionState, 'stopped', JSON.stringify(result))
  assert.throws(() => tmux(socket, 'has-session', '-t', '=claude-1'))
  assert.deepEqual(['claude-2', 'claude-10'].map(name => tmux(socket, 'display-message', '-p', '-t', `=${name}:`, '#{pane_pid}')), retained)
  assert.equal(tmux(otherSocket, 'display-message', '-p', '-t', '=claude-1:', '#{pane_pid}'), otherPid)
  assert(!c.mock.messages.some(frame => frame.data))
  const missing = await c.control.stop(owner, target, 'real-force-absent', 'force', undefined, 0, signal())
  assert.equal(missing.sessionState, 'stopped'); assert.equal(missing.delivery, 'not_sent')
})
test('真实隔离 tmux：已确认的最后一个会话退出后服务器消失，初次缺失仍保持未知', { skip: process.platform === 'win32', timeout: 15_000 }, async t => {
  const socket = `dsh-last-stop-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-1', 'sleep 600')
  t.after(() => { try { tmux('kill-server') } catch {} })
  const c = await controlContext({ tmuxSocket: socket }, true); t.after(c.close)
  assert.equal((await c.control.stop(owner, target, 'last-session-stop', 'force', undefined, 1000, signal())).sessionState, 'stopped')
  const absent = await c.control.stop(owner, target, 'last-session-query', 'force', undefined, 0, signal())
  assert.equal(absent.sessionState, 'unknown'); assert.equal(absent.delivery, 'not_sent')
  assert.equal(c.mock.commands.filter(command => command.includes('kill-session')).length, 1)
})
test('真实隔离 tmux：探测后同名会话已重建，旧身份命令拒绝结束新会话', { skip: process.platform === 'win32', timeout: 10_000 }, t => {
  const socket = `dsh-replaced-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  const shell = (command: string) => execFileSync('sh', ['-c', command], { encoding: 'utf8' })
  tmux('new-session', '-d', '-s', 'claude-1', 'sleep 600'); tmux('new-session', '-d', '-s', 'claude-2', 'sleep 600')
  t.after(() => { try { tmux('kill-server') } catch {} })
  const config = configDefaults({ tmuxSocket: socket })
  const original = parseStopProbe(shell(stopProbeCommand(config, 1, 'abc')), 'abc')!
  tmux('kill-session', '-t', '=claude-1'); tmux('new-session', '-d', '-s', 'claude-1', 'sleep 600')
  const pid = tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}')
  assert.throws(() => parseKillSession(shell(killSessionCommand(config, 1, original, 'abc')), 'abc'), { code: 'session_changed' })
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}'), pid)
})

test('真实隔离 tmux：启动前陈旧 default 与实际 claude 附着，正常退出后仍存在不得报告 stopped', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-stop-sockets-')), previous = process.env.TMUX_TMPDIR
  process.env.TMUX_TMPDIR = dir
  const tmux = (socket: string, ...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  t.after(() => { for (const socket of ['default', 'claude']) try { tmux(socket, 'kill-server') } catch {} ; if (previous === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = previous; rmSync(dir, { recursive: true, force: true }) })
  tmux('default', 'new-session', '-d', '-s', 'unrelated', 'sleep 600')
  tmux('claude', 'new-session', '-d', '-s', 'claude-1', 'python3', '-I', '-u', '-c', "while True: input('fixture> ')")
  tmux('claude', 'new-session', '-d', '-s', 'claude-2', 'sleep 600')
  const otherPid = tmux('claude', 'display-message', '-p', '-t', '=claude-2:', '#{pane_pid}')
  const c = await controlContext({}, true); t.after(c.close)
  // 模拟启动前探测为 default、启动器最终附着 claude 后保存的原始连接状态。
  const broker = c.broker as unknown as { attachments: Map<string, { config: ReturnType<typeof configDefaults>; launcherSocketUnverified: boolean }> }
  const attachment = [...broker.attachments.values()][0]!
  attachment.config = configDefaults({ tmuxSocket: 'default' }); attachment.launcherSocketUnverified = true
  let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const until = Date.now() + 5000
  while (!page.inputReady && Date.now() < until) { await c.control.read(owner, target, page.nextCursor, 16384, 200, signal()); page = await c.control.read(owner, target, undefined, 16384, 0, signal()) }
  assert(page.inputReady, page.text)
  const result = await c.control.stop(owner, target, 'stale-launch-socket', 'graceful', page.inputCursor, 300, signal())
  assert.equal(result.sessionState, 'running', JSON.stringify(result)); assert.equal(result.delivery, 'sent')
  assert.equal(attachment.config.tmuxSocket, 'claude')
  tmux('claude', 'has-session', '-t', '=claude-1')
  assert.equal(tmux('claude', 'display-message', '-p', '-t', '=claude-2:', '#{pane_pid}'), otherPid)
  tmux('default', 'has-session', '-t', '=unrelated')
})

test('真实隔离 tmux：空槽经 cc9 启动器从 default 切到 claude 后停止', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-launch-')), oldHome = process.env.HOME, oldTmp = process.env.TMUX_TMPDIR, oldShell = process.env.SHELL, oldPath = process.env.PATH
  process.env.HOME = dir; process.env.TMUX_TMPDIR = dir; process.env.SHELL = join(dir, 'bash'); process.env.PATH = `${dir}/.local/bin:${oldPath ?? ''}`
  writeFileSync(join(dir, 'bash'), '#!/bin/sh\nshift\nexec /bin/sh -c "$1"\n', { mode: 0o755 })
  mkdirSync(join(dir, '.local', 'bin'), { recursive: true })
  writeFileSync(join(dir, '.local', 'bin', 'cc9'), `#!/bin/sh\nexec tmux -L claude new-session -A -s claude-9 python3 -I -u -c "while True: input('fixture> ')"\n`, { mode: 0o755 })
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', 'claude', ...args], { encoding: 'utf8' }).trim()
  t.after(() => { try { tmux('kill-server') } catch {} ; if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome; if (oldTmp === undefined) delete process.env.TMUX_TMPDIR; else process.env.TMUX_TMPDIR = oldTmp; if (oldShell === undefined) delete process.env.SHELL; else process.env.SHELL = oldShell; if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath; rmSync(dir, { recursive: true, force: true }) })
  const ninth = { ...target, slot: 9 as const }
  const c = await controlContext({ directory: dir }, true, {}, true, ninth); t.after(c.close)
  let page = await c.control.read(owner, ninth, undefined, 16384, 0, signal())
  const until = Date.now() + 5000
  while (!page.inputReady && Date.now() < until) { await c.control.read(owner, ninth, page.nextCursor, 16384, 200, signal()); page = await c.control.read(owner, ninth, undefined, 16384, 0, signal()) }
  assert(page.inputReady, page.text)
  tmux('new-session', '-d', '-s', 'claude-2', 'sleep 600')
  const result = await c.control.stop(owner, ninth, 'real-launch-socket', 'graceful', page.inputCursor, 300, signal())
  assert.equal(result.sessionState, 'running', JSON.stringify(result)); assert.equal(result.delivery, 'sent')
  tmux('has-session', '-t', '=claude-9'); tmux('has-session', '-t', '=claude-2')
  assert(c.mock.commands.some(command => command.includes('DSH_ATTACHED_END_')))
})
