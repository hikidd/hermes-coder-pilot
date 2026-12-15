import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { controlContext, owner, signal, target } from '../fixtures/control-context.ts'

test('真实 raw PTY：DSH 选择菜单、提交权限回答、核对信任目录并在运行中追加消息', { skip: process.platform === 'win32', timeout: 30_000 }, async t => {
  const socket = `dsh-interaction-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-1', 'python3', '-I', fileURLToPath(new URL('../fixtures/interaction_tui.py', import.meta.url)))
  t.after(() => { try { tmux('kill-server') } catch {} })
  const pid = tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}')
  const c = await controlContext({ tmuxSocket: socket }, true); t.after(c.close)
  const screen = async (expected: string) => {
    let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
    const until = Date.now() + 5000
    while (!page.text.includes(expected) && Date.now() < until) {
      await c.control.read(owner, target, page.nextCursor, 16384, 500, signal())
      page = await c.control.read(owner, target, undefined, 16384, 0, signal())
    }
    assert(page.text.includes(expected), `缺少 ${expected}: ${page.text}`)
    return page
  }
  let page = await screen('fixture>')
  assert.equal((await c.control.deliver(owner, target, 'real-menu-command', 'task', 'menu', page.inputCursor, signal())).delivery, 'sent')
  page = await screen('开放范围')
  assert.equal(page.input.kind, 'menu')
  assert.equal((await c.control.sendKeys(owner, target, 'real-menu-down', { key: 'down', intent: 'answer' }, page.nextCursor, signal())).delivery, 'sent')
  page = await screen('Selected=2')
  assert.equal((await c.control.sendKeys(owner, target, 'real-menu-enter', { key: 'enter', intent: 'answer' }, page.nextCursor, signal())).delivery, 'sent')
  page = await screen('CHOICE=2')
  assert.equal((await c.control.deliver(owner, target, 'real-permission-command', 'task', 'confirm', page.inputCursor, signal())).delivery, 'sent')
  page = await screen('Allow fixture action?')
  assert.equal((await c.control.sendKeys(owner, target, 'real-permission-answer', { key: 'text', text: 'y', intent: 'permission' }, page.nextCursor, signal())).delivery, 'sent')
  page = await screen('[y/n] y')
  assert.equal((await c.control.sendKeys(owner, target, 'real-permission-enter', { key: 'enter', intent: 'permission' }, page.nextCursor, signal())).delivery, 'sent')
  page = await screen('APPROVED')
  assert.equal((await c.control.deliver(owner, target, 'real-trust-command', 'task', 'trust', page.inputCursor, signal())).delivery, 'sent')
  page = await screen('I trust this folder')
  assert.equal((await c.control.sendKeys(owner, target, 'real-trust-wrong', { key: 'enter', intent: 'trust', trustDirectory: '/home/coder' }, page.nextCursor, signal())).code, 'trust_scope_required')
  assert.equal((await c.control.sendKeys(owner, target, 'real-trust-exact', { key: 'enter', intent: 'trust', trustDirectory: '/home/coder/team-ai-runtime' }, page.nextCursor, signal())).delivery, 'sent')
  page = await screen('TRUSTED=1')
  assert.equal((await c.control.deliver(owner, target, 'real-busy-command', 'task', 'busy', page.inputCursor, signal())).delivery, 'sent')
  page = await screen('esc to interrupt')
  assert.equal(page.input.kind, 'busy'); assert(!page.inputReady)
  const result = await c.control.deliver(owner, target, 'real-busy-followup', 'task', '追加过滤免填工时部门', page.inputCursor, signal(), 'paste')
  assert.equal(result.delivery, 'sent')
  await screen('FOLLOWUP_ACK=追加过滤免填工时部门')
  assert.equal(tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}'), pid)
})
