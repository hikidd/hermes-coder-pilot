import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Auth, Login } from '../src/host/auth.ts'
import { AppError } from '../src/host/errors.ts'
import { TerminalBroker } from '../src/host/terminal-broker.ts'
import { TerminalOutput } from '../src/host/terminal-output.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { createRoutes } from '../src/host/routes.ts'
import type { SessionControl } from '../src/host/session-control.ts'
import { ROUTES } from '../src/shared/contracts.ts'

const id = '11111111-1111-4111-8111-111111111111'
function fixture() {
  let valid = true
  const login = {} as Login
  const auth = {
    ready: Promise.resolve(), onReset: () => () => {},
    require: () => { if (!valid) throw new AppError('login_required', '请先登录 Coder。', 401); return login },
    assert: (candidate: Login) => { if (!valid || candidate !== login) throw new AppError('stale_login', '登录已改变。', 409) },
  } as unknown as Auth
  const broker = new TerminalBroker(auth, configDefaults())
  const output = new TerminalOutput()
  const attachment = { login, output, connected: true, ended: undefined as string | undefined }
  const view = { id, attachment, writable: true, owner: undefined as string | undefined, seq: 0, busy: false, expiry: undefined as ReturnType<typeof setTimeout> | undefined }
  const views = (broker as unknown as { views: Map<string, typeof view> }).views
  views.set(id, view)
  const route = createRoutes(auth, broker, {} as SessionControl).find(item => item.path === ROUTES.terminalState)!
  const get = (value = id) => route.fetch(new Request(`http://dsh${ROUTES.terminalState}?id=${value}`))
  return { broker, output, attachment, view, views, route, get, logout: () => { valid = false }, close: () => { clearTimeout(view.expiry); views.clear(); output.dispose() } }
}

test('快照返回完整活动视口、尺寸、真实光标和连接状态，重复读取刷新视图有效期', async t => {
  const c = fixture(); t.after(c.close)
  c.output.resize(12, 3)
  c.output.write(Buffer.from('old\r\nline1\r\nline2\r\n\x1b[31m中文\x1b[0m\x1b[2;3H'))
  assert.deepEqual(c.route.methods, ['GET'])
  const first = await c.get(); assert.equal(first.status, 200)
  assert.equal(first.headers.get('cache-control'), 'no-store')
  const value = await first.json()
  assert.deepEqual(value, { text: 'line1\nline2\n中文', ansiText: 'line1\nline2\n\x1b[0;38;5;1m中文\x1b[0m', cursor: c.output.cursor, connected: true, writable: true, cols: 12, rows: 3, cursorX: 2, cursorY: 1 })
  const expiry = c.view.expiry
  assert.deepEqual(await (await c.get()).json(), value)
  assert.notEqual(c.view.expiry, expiry)
  c.view.writable = false; c.attachment.connected = false
  const disconnected = await (await c.get()).json()
  assert.equal(disconnected.writable, false); assert.equal(disconnected.connected, false); assert(disconnected.message)
  c.attachment.ended = '连接已结束。'
  const ended = await (await c.get()).json()
  assert.equal(ended.ended, true); assert.equal(ended.message, '连接已结束。')
})

test('快照拒绝无效、关闭和模型视图，不允许只读视图写入', async t => {
  const c = fixture(); t.after(c.close)
  assert.equal((await c.get('bad')).status, 400)
  c.view.owner = 'other-conversation'
  const denied = await c.get(); assert.equal(denied.status, 403); assert.equal((await denied.json()).error.code, 'wrong_view')
  c.view.owner = undefined; c.view.writable = false
  await assert.rejects(c.broker.action({ id, seq: 1, action: 'input', data: 'x' }), /只读/)
  c.views.delete(id)
  const gone = await c.get(); assert.equal(gone.status, 410); assert.equal((await gone.json()).error.code, 'terminal_gone')
})

test('未登录的快照请求先拒绝登录，禁用终端时不读取视图', async t => {
  const c = fixture(); t.after(c.close)
  c.logout(); c.views.clear()
  const result = await c.get()
  assert.equal(result.status, 401); assert.equal((await result.json()).error.code, 'login_required')
  const disabled = new TerminalBroker({ onReset() {} } as unknown as Auth, configDefaults({ terminals: false }))
  await assert.rejects(disabled.snapshot(id), (error: AppError) => error.code === 'terminals_disabled')
})

test('尺寸变化即使文本和光标相同也更新快照版本', async t => {
  const c = fixture(); t.after(c.close)
  c.output.write(Buffer.from('short'))
  const before = await c.broker.snapshot(id)
  c.output.resize(120, 30)
  const after = await c.broker.snapshot(id)
  assert.equal(after.text, before.text); assert.equal(after.cursorX, before.cursorX)
  assert.notEqual(after.cursor, before.cursor); assert.equal(after.cols, 120)
})

test('活动备用视口从单元格还原样式，纯颜色变化更新快照版本', async t => {
  const c = fixture(); t.after(c.close)
  c.output.resize(10, 3)
  c.output.write(Buffer.from('normal\x1b[?1049h\x1b[H\x1b]0;omitted-title\x07\x1b[1;38;2;1;2;3;48;5;200m宽字 \x1b[0m'))
  const first = await c.broker.snapshot(id)
  assert.equal(first.text, '宽字')
  assert.equal(first.ansiText, '\x1b[0;1;48;5;200;38;2;1;2;3m宽字 \x1b[0m\n\n')
  c.output.write(Buffer.from('\x1b[H\x1b[1;38;2;1;2;4;48;5;200m宽字 \x1b[0m'))
  const second = await c.broker.snapshot(id)
  assert.equal(second.text, first.text)
  assert.notEqual(second.ansiText, first.ansiText)
  assert.notEqual(second.cursor, first.cursor)
  assert.equal((await c.output.read(undefined, 4096, 0, undefined, 'viewport')).text, '宽字')
  c.output.write(Buffer.from('\x1b[?1049l'))
  const normal = await c.broker.snapshot(id)
  assert.equal(normal.text, 'normal'); assert.equal(normal.ansiText, undefined)
})

test('超出彩色快照字节上限时保留完整纯文本视口', async t => {
  const c = fixture(); t.after(c.close)
  c.output.resize(200, 70)
  const line = '\x1b[38;2;1;2;3mA\x1b[38;2;4;5;6mB'.repeat(99)
  c.output.write(Buffer.from(Array(69).fill(line).join('\r\n')))
  const value = await c.broker.snapshot(id)
  assert.equal(value.text, Array(69).fill('AB'.repeat(99)).join('\n'))
  assert.equal(value.ansiText, undefined)
})

test('等待输出刷新期间视图关闭或登录失效时不能返回屏幕', async t => {
  for (const change of ['close', 'logout'] as const) {
    const c = fixture()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const original = c.output.flush.bind(c.output)
    c.output.flush = async () => { await blocked; await original() }
    c.output.write(Buffer.from('private'))
    const response = c.get()
    await new Promise<void>(resolve => setImmediate(resolve))
    if (change === 'close') c.views.delete(id); else c.logout()
    release()
    const result = await response
    assert.equal(result.status, change === 'close' ? 410 : 409)
    assert(!(await result.text()).includes('private'))
    c.close()
  }
})
