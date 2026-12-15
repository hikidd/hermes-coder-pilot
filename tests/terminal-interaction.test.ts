import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AppError } from '../src/host/errors.ts'
import { CoderPty } from '../src/host/coder-pty.ts'
import { keyStroke, type KeyStroke } from '../src/host/terminal-input.ts'
import { controlContext, owner, signal, target } from './fixtures/control-context.ts'

type Fixture = Awaited<ReturnType<typeof controlContext>>
async function show(c: Fixture, text: string) {
  const previous = await c.control.read(owner, target, undefined, 16384, 0, signal())
  for (const socket of c.mock.sockets) socket.send(text)
  await c.control.read(owner, target, previous.nextCursor, 16384, 1000, signal())
  return c.control.read(owner, target, undefined, 16384, 0, signal(), 'viewport')
}
const menu = '\x1b[2J\x1b[H请选择开放范围\r\n❯ 1. 当前组织全部门\r\n  2. 所有组织\r\nEnter to select · ↑/↓ to navigate'
const trust = '\x1b[2J\x1b[HAccessing workspace:\r\n/home/coder/team-ai-runtime\r\nYes, I trust this folder\r\nNo, exit\r\nEnter to select'

test('菜单按键走独立接口，按请求去重，旧屏幕及 inputCursor 不能再次提交', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await show(c, menu)
  assert.equal(page.input.kind, 'menu')
  const keys: KeyStroke = { key: 'down', intent: 'answer' }
  const results = await Promise.all([1, 2, 3].map(() => c.control.sendKeys(owner, target, 'menu-down-01', keys, page.nextCursor, signal())))
  assert(results.every(result => result.delivery === 'sent'))
  assert.equal((await c.control.sendKeys(owner, target, 'menu-enter-old', { key: 'enter', intent: 'answer' }, page.nextCursor, signal())).code, 'stale_output')
  assert.equal((await c.control.sendKeys(owner, target, 'menu-input-token', keys, page.inputCursor, signal())).code, 'stale_output')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(c.mock.messages.filter(frame => frame.data === '\x1b[B').length, 1)
  await assert.rejects(c.control.sendKeys(owner, target, 'menu-down-01', { key: 'up', intent: 'answer' }, page.nextCursor, signal()), /requestId/)
})
test('权限回答文字不自动提交，所有发送共用去重账本', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await show(c, '\x1b[2J\x1b[HAllow fixture action? [y/n] ')
  const result = await c.control.sendKeys(owner, target, 'permission-text', { key: 'text', text: 'y', intent: 'permission' }, page.nextCursor, signal())
  assert.equal(result.delivery, 'sent')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert(c.mock.messages.some(frame => frame.data === 'y'))
  assert(!c.mock.messages.some(frame => frame.data === 'y\r'))
  await assert.rejects(c.control.deliver(owner, target, 'permission-text', 'interrupt', '', undefined, signal()), /requestId/)
})
test('目录信任要求匹配明确目录，不能假冒用途或跳过目录核对', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await show(c, trust)
  assert.equal(page.input.kind, 'trust')
  for (const [id, keys] of [
    ['trust-answer', { key: 'enter', intent: 'answer' }],
    ['trust-no-path', { key: 'enter', intent: 'trust' }],
    ['trust-parent', { key: 'enter', intent: 'trust', trustDirectory: '/home/coder' }],
  ] as [string, KeyStroke][]) {
    const result = await c.control.sendKeys(owner, target, id, keys, page.nextCursor, signal())
    assert.equal(result.delivery, 'not_sent'); assert.equal(result.code, 'trust_scope_required')
  }
  assert(!c.mock.messages.some(frame => frame.data))
  const sent = await c.control.sendKeys(owner, target, 'trust-exact-path', { key: 'enter', intent: 'trust', trustDirectory: '/home/coder/team-ai-runtime' }, page.nextCursor, signal())
  assert.equal(sent.delivery, 'sent')
})
test('非信任菜单不能提交信任操作', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await show(c, menu)
  assert.equal((await c.control.sendKeys(owner, target, 'trust-wrong-screen', { key: 'enter', intent: 'trust', trustDirectory: '/home/coder/team-ai-runtime' }, page.nextCursor, signal())).code, 'trust_prompt_required')
})
test('运行中补充消息使用括号粘贴，正文刷新后 inputCursor 仍可用', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await show(c, '\x1b[2J\x1b[H\x1b[?2004hworking\r\n❯\r\nesc to interrupt\x1b[1;1H')
  assert(!page.inputReady); assert.equal(page.input.kind, 'busy')
  const updated = await show(c, '\x1b[1;1Hmore work')
  assert.equal(updated.inputCursor, page.inputCursor); assert.notEqual(updated.nextCursor, page.nextCursor)
  assert.equal((await c.control.deliver(owner, target, 'busy-default', 'task', '请同时过滤免填工时部门', page.inputCursor, signal())).code, 'input_not_ready')
  const result = await c.control.deliver(owner, target, 'busy-followup', 'task', '请同时过滤免填工时部门', page.inputCursor, signal(), 'paste')
  assert.equal(result.delivery, 'sent')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert(c.mock.messages.some(frame => frame.data === '\x1b[200~请同时过滤免填工时部门\x1b[201~\r'))
})
test('回答框可以输入短答后单独提交，不要求被识别为选择菜单', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  assert.equal((await c.control.sendKeys(owner, target, 'answer-box-text', { key: 'text', text: '当前组织', intent: 'answer' }, page.nextCursor, signal())).delivery, 'sent')
  await new Promise(resolve => setTimeout(resolve, 20))
  const typed = await c.control.read(owner, target, undefined, 1024, 0, signal())
  assert.equal((await c.control.sendKeys(owner, target, 'answer-box-enter', { key: 'enter', intent: 'answer' }, typed.nextCursor, signal())).delivery, 'sent')
})
test('粘贴路径不允许菜单、缺失括号粘贴、已有文字', async t => {
  const c = await controlContext(); t.after(c.close)
  for (const [id, text, code] of [
    ['paste-menu', '\x1b[?2004h' + menu, 'input_not_ready'],
    ['paste-no-mode', '\x1b[2J\x1b[H\x1b[?2004lworking\r\n❯\r\nesc to interrupt', 'paste_not_ready'],
    ['paste-typed', '\x1b[2J\x1b[H\x1b[?2004h❯ unfinished\r\nesc to interrupt', 'input_not_ready'],
  ]) {
    const page = await show(c, text!)
    const result = await c.control.deliver(owner, target, id!, 'task', 'follow up', page.inputCursor, signal(), 'paste')
    assert.equal(result.delivery, 'not_sent'); assert.equal(result.code, code)
  }
  assert(!c.mock.messages.some(frame => frame.data))
})
test('手动输入立即使旧输入观察失效，不要求交接控制', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await c.control.read(owner, target, undefined, 1024, 0, signal())
  t.mock.method(CoderPty.prototype, 'send', async () => {})
  await c.input('someone typing')
  const result = await c.control.deliver(owner, target, 'after-manual-key', 'task', 'hello', page.inputCursor, signal())
  assert.equal(result.code, 'stale_output')
  assert.equal(c.broker.control().hermesAllowed, true)
})
test('按键投递 unknown 不重发，归属和注销仍生效', async t => {
  const c = await controlContext(); t.after(c.close)
  const page = await show(c, menu)
  let attempts = 0
  t.mock.method(CoderPty.prototype, 'send', async () => { ++attempts; throw new AppError('input_unknown', 'synthetic lost ack', 409) })
  const keys: KeyStroke = { key: 'enter', intent: 'answer' }
  const first = await c.control.sendKeys(owner, target, 'keys-unknown', keys, page.nextCursor, signal())
  assert.equal(first.delivery, 'unknown')
  assert.deepEqual(await c.control.sendKeys(owner, target, 'keys-unknown', keys, page.nextCursor, signal()), first)
  assert.equal(attempts, 1)
  const handle = await c.broker.open(target, true, false, 100, 30, owner)
  await assert.rejects(c.broker.sendKeysModel(handle.id, 'forged-owner', keys, page.nextCursor, signal(), () => {}), { code: 'wrong_owner' })
  await c.auth.logout()
  await assert.rejects(c.control.sendKeys(owner, target, 'keys-logout', keys, page.nextCursor, signal()), /登录/)
})
test('按键参数拒绝任意转义序列、重复提交、控制字符和模糊信任目录', () => {
  for (const value of [
    { key: '\x1b[B', intent: 'answer' }, { key: 'enter', intent: 'answer', repeat: 2 },
    { key: 'text', intent: 'answer', text: 'a\rb' }, { key: 'text', intent: 'answer', text: '/exit' },
    { key: 'enter', intent: 'trust', trustDirectory: '/' }, { key: 'enter', intent: 'trust', trustDirectory: '/tmp/../home' },
  ]) assert.throws(() => keyStroke(value as KeyStroke))
})
