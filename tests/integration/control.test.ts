import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { controlContext, owner, signal, target } from '../fixtures/control-context.ts'

test('真实隔离 tmux：DSH 发任务、用户打开同一终端确认、DSH 继续，关闭视图不结束 cc', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const socket = `dsh-control-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-1', 'python3', '-I', fileURLToPath(new URL('../fixtures/interactive.py', import.meta.url)))
  t.after(() => { try { tmux('kill-server') } catch {} })
  const pid = tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}')
  const c = await controlContext({ tmuxSocket: socket }, true); t.after(c.close)
  await c.control.read(owner, target, undefined, 16384, 0, signal())
  c.broker.close(c.ui.id)
  const screen = async (expected: string, count = 1) => {
    const matches = (text: string) => text.split(expected).length - 1 >= count
    let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
    const until = Date.now() + 7000
    while (!matches(page.text) && Date.now() < until) {
      await c.control.read(owner, target, page.nextCursor, 16384, 1000, signal())
      page = await c.control.read(owner, target, undefined, 16384, 0, signal())
    }
    assert(matches(page.text), `Missing ${expected} × ${count}: ${page.text}`); return page
  }
  const greeting = await screen('fixture>')
  const confirm = await c.control.deliver(owner, target, 'real-confirm-01', 'task', 'confirm', greeting.nextCursor, signal())
  assert.equal(confirm.delivery, 'sent'); await screen('Allow fixture action?')
  const manual = await c.broker.open(target, false, false, 100, 30)
  const second = await c.broker.open(target, false, false, 100, 30)
  assert(manual.writable && second.writable)
  const viewing = new AbortController()
  const reader = c.broker.stream(manual.id, AbortSignal.any([viewing.signal, AbortSignal.timeout(5000)])).body!.getReader()
  let visible = ''
  try {
    while (!visible.includes('Allow fixture action?')) {
      const chunk = await reader.read()
      if (chunk.done) break
      const frame = JSON.parse(new TextDecoder().decode(chunk.value))
      if (frame.type === 'state') assert(frame.connected && frame.writable)
      if (frame.type === 'output') visible += Buffer.from(frame.data, 'base64').toString('utf8')
    }
    assert(visible.includes('Allow fixture action?'), '新打开的手动终端应显示 DSH 正在等待的权限菜单')
  } finally { viewing.abort(); await reader.cancel() }
  await c.broker.action({ id: manual.id, seq: 1, action: 'input', data: 'y\r' })
  await screen('APPROVED')
  await c.broker.action({ id: second.id, seq: 1, action: 'input', data: 'status\r' })
  await screen('STATUS_ACK')
  c.broker.close(second.id)
  const ready = await screen('fixture>')
  const hello = await c.control.deliver(owner, target, 'real-hello-01', 'task', 'hello', ready.nextCursor, signal())
  assert.equal(hello.delivery, 'sent'); await screen('HELLO_ACK')
  const first = await screen('fixture>')
  const sends = await Promise.all([1, 2, 3].map(() => c.control.deliver(owner, target, 'real-task-01', 'task', 'status', first.nextCursor, signal())))
  assert(sends.every(result => result.delivery === 'sent'), JSON.stringify(sends))
  await screen(`FIXTURE_PID=${pid} STATUS_ACK`, 2)
  assert.equal(c.mock.messages.filter(frame => frame.data?.replace(/\x1b\[20[01]~/g, '') === 'status\r').length, 2)
  let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const long = await c.control.deliver(owner, target, 'real-long-01', 'task', 'long', page.nextCursor, signal())
  assert.equal(long.delivery, 'sent'); await screen('WORKING')
  const interrupted = await c.control.deliver(owner, target, 'real-stop-01', 'interrupt', '', undefined, signal())
  assert.equal(interrupted.delivery, 'sent'); await screen('INTERRUPTED_SESSION_PRESERVED')
  await c.control.deliver(owner, target, 'real-stop-01', 'interrupt', '', undefined, signal())
  assert.equal(c.mock.messages.filter(frame => frame.data === '\x03').length, 1)
  await c.broker.action({ id: manual.id, seq: 2, action: 'input', data: 'status\r' })
  await screen('STATUS_ACK', 3)
  page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const continued = await c.control.deliver(owner, target, 'real-after-human', 'task', 'hello', page.nextCursor, signal())
  assert.equal(continued.delivery, 'sent'); await screen('HELLO_ACK', 2)
  assert.equal(c.broker.control().hermesAllowed, true)
  c.control.dispose(); c.broker.close(manual.id)
  const until = Date.now() + 5000
  while (tmux('display-message', '-p', '-t', '=claude-1:', '#{session_attached}') !== '0' && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{session_attached}'), '0')
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}'), pid)
})
