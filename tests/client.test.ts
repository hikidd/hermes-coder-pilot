import { test } from 'node:test'
import assert from 'node:assert/strict'
import { api, setRest } from '../src/client/api.ts'
import { resolveTerminalTransport, snapshotDisplay, TerminalClient } from '../src/client/terminal-client.ts'
import headless from '@xterm/headless'
import type { TerminalFrame } from '../src/shared/contracts.ts'
import { AGENT, WORKSPACE } from './fixtures/mock-coder.ts'

const handle = { id: '77777777-7777-4777-8777-777777777777', target: { workspaceId: WORKSPACE, agentId: AGENT, slot: 1 as const }, writable: true }
test('JSON uses the SDK namespace and parsed result', async t => {
  t.after(() => setRest(undefined))
  setRest(async <T>(path: string, options?: { method?: string }) => {
    assert.equal(path, '/state'); assert.equal(options?.method, 'GET')
    return { authenticated: false, directory: '/home/coder/workspace', terminals: true } as T
  })
  assert.equal((await api.state()).authenticated, false)
})
test('传输模式仅明确 snapshot 时轮询，空字段兼容 SSE，未知非空模式拒绝', () => {
  for (const value of [undefined, null, '', 'sse']) assert.equal(resolveTerminalTransport(value), 'sse')
  assert.equal(resolveTerminalTransport('snapshot'), 'snapshot')
  for (const value of ['future-mode', 'SNAPSHOT', ' ', false, 0, {}]) assert.throws(() => resolveTerminalTransport(value), /传输模式未知/)
})
test('旧版 state 缺少 terminalTransport 时实际读取 SSE，不请求快照', async t => {
  t.after(() => setRest(undefined))
  const globals = globalThis as unknown as { window: unknown }
  const originalWindow = globals.window
  globals.window = { location: { origin: 'https://example.test' }, __HERMES_AUTH_REQUIRED__: true }
  t.after(() => { globals.window = originalWindow })
  const restPaths: string[] = []; let streams = 0
  setRest(async <T>(path: string) => {
    restPaths.push(path)
    assert.equal(path, '/state', '旧后端不应收到 terminal/state 请求')
    return { authenticated: true, directory: '/home/coder/workspace', terminals: true } as T
  })
  const frames: TerminalFrame[] = [{ type: 'state', connected: true, writable: true }, { type: 'output', data: Buffer.from('legacy output').toString('base64') }, { type: 'end', message: 'closed' }]
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, '/api/plugins/coder-pilot/terminal/stream')
    assert.equal(url.searchParams.get('id'), handle.id); streams++
    return new Response(frames.map(frame => JSON.stringify(frame) + '\n').join(''))
  })
  const state = await api.state()
  assert.equal(Object.hasOwn(state, 'terminalTransport'), false)
  const received: TerminalFrame[] = []
  const client = new TerminalClient(handle, {
    reset() {}, error: message => assert.fail(message), frame: frame => { received.push(frame) },
    snapshot() { assert.fail('缺字段必须读取原 SSE') },
  }, resolveTerminalTransport(state.terminalTransport))
  await client.read()
  assert.equal(streams, 1); assert.deepEqual(restPaths, ['/state']); assert.deepEqual(received, frames)
})
test('SDK errors preserve the profile restriction', async t => {
  t.after(() => setRest(undefined))
  setRest(async <T>() => { throw new Error('409: {"detail":"仅支持默认 profile"}') })
  await assert.rejects(api.state(), /仅支持默认 profile/)
})
test('failed/unknown input locks the queue; approval is never retried', async t => {
  t.after(() => setRest(undefined))
  let posts = 0; let failed = ''; const bodies: unknown[] = []
  setRest(async <T>(path: string, options?: { body?: unknown }) => {
    if (path === '/terminal/close') return { closed: true } as T
    ++posts; bodies.push(options?.body); throw new Error('simulated lost acknowledgement')
  })
  const client = new TerminalClient(handle, { reset() {}, frame() {}, error: message => { failed = message } }, 'sse')
  client.action({ action: 'input', data: 'y\r' }); client.action({ action: 'input', data: '\x03' })
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(posts, 1); assert(failed.includes('输入已锁定')); assert.equal((bodies[0] as { seq: number }).seq, 1); client.close()
})
test('NDJSON streams through cookie auth with base path and active profile', async t => {
  t.after(() => setRest(undefined))
  const globals = globalThis as unknown as { window: unknown }
  const originalWindow = globals.window
  globals.window = { location: { origin: 'https://example.test' }, __HERMES_BASE_PATH__: '/hermes', __HERMES_AUTH_REQUIRED__: true }
  t.after(() => { globals.window = originalWindow })
  const frames: TerminalFrame[] = [{ type: 'state', connected: true, writable: true }, { type: 'output', data: Buffer.from('汉字🙂\x1b[31m').toString('base64') }, { type: 'end', message: 'closed' }]
  const wire = new TextEncoder().encode(frames.map(frame => JSON.stringify(frame) + '\n').join(''))
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    assert.equal(url.pathname, '/hermes/api/plugins/coder-pilot/terminal/stream')
    assert.equal(url.searchParams.get('profile'), 'work'); assert.equal(url.searchParams.get('id'), handle.id)
    assert.equal(init?.credentials, 'same-origin')
    return new Response(new ReadableStream({ start(controller) { for (let i = 0; i < wire.length; i += 7) controller.enqueue(wire.subarray(i, i + 7)); controller.close() } }))
  })
  setRest(async <T>() => ({ closed: true } as T), () => 'work')
  const received: TerminalFrame[] = []; let resets = 0
  const client = new TerminalClient(handle, { reset: () => { ++resets }, frame: frame => { received.push(frame) }, error: message => { throw new Error(message) } }, 'sse')
  await client.read(); assert.equal(resets, 1); assert.deepEqual(received, frames); client.close()
})
test('private webapp sends the host session header without putting it in the URL', async t => {
  t.after(() => setRest(undefined))
  const globals = globalThis as unknown as { window: unknown; sessionStorage: unknown }
  const originalWindow = globals.window, originalStorage = globals.sessionStorage
  globals.window = { location: { origin: 'https://example.test' }, __HERMES_BASE_PATH__: '/base', __HERMES_UI_SURFACE__: 'webapp' }
  globals.sessionStorage = { getItem: (key: string) => { assert.equal(key, 'hermes.webapp.session.v1:["https://example.test","/base"]'); return 'test-session' } }
  t.after(() => { globals.window = originalWindow; globals.sessionStorage = originalStorage })
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    assert(!String(input).includes('test-session'))
    assert.equal(new Headers(init?.headers).get('X-Hermes-Session-Token'), 'test-session')
    return new Response('')
  })
  setRest(async <T>() => null as T, () => 'default')
  await api.stream('handle', new AbortController().signal)
})

test('停止等待已发送输入，丢弃排队输入且不重复发送', async t => {
  t.after(() => setRest(undefined))
  let entered!: () => void; let finish!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), pending = new Promise<void>(resolve => { finish = resolve })
  const calls: { path: string; body: unknown }[] = []
  setRest(async <T>(path: string, options?: { body?: unknown }) => {
    calls.push({ path, body: options?.body })
    if (path === '/terminal/action') { entered(); await pending; return { seq: 1, writable: true } as T }
    return { delivery: 'sent', sessionState: 'stopped', message: '已结束' } as T
  })
  const client = new TerminalClient(handle, { reset() {}, frame() {}, error: message => { throw new Error(message) } }, 'sse')
  client.action({ action: 'input', data: 'in flight' }); await started
  client.action({ action: 'input', data: 'queued' })
  const first = client.stop('force'), second = client.stop('force')
  assert.equal(first, second); client.action({ action: 'input', data: 'after' }); finish()
  assert.equal((await first).sessionState, 'stopped')
  assert.deepEqual(calls.map(call => call.path), ['/terminal/action', '/terminal/stop'])
  const body = calls[1]?.body as Record<string, unknown>
  assert.equal(body.id, handle.id); assert.equal(body.mode, 'force'); assert.equal(body.slot, 1)
  assert.equal(typeof body.requestId, 'string')
})
test('停止结果未知时不重放或恢复输入', async t => {
  t.after(() => setRest(undefined))
  let requests = 0
  setRest(async <T>() => { ++requests; throw new Error('lost response') })
  const client = new TerminalClient(handle, { reset() {}, frame() {}, error() {} }, 'sse')
  await assert.rejects(client.stop('force')); await assert.rejects(client.stop('force'))
  client.action({ action: 'input', data: 'not sent' }); await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, 1)
})

test('正常结束发送 graceful 模式并保留明确目标', async t => {
  t.after(() => setRest(undefined))
  let request: { path: string; body: unknown } | undefined
  setRest(async <T>(path: string, options?: { body?: unknown }) => {
    request = { path, body: options?.body }
    return { delivery: 'not_sent', sessionState: 'running', message: '会话未空闲' } as T
  })
  const client = new TerminalClient(handle, { reset() {}, frame() {}, error() {} }, 'sse')
  const result = await client.stop('graceful')
  assert.equal(result.sessionState, 'running')
  assert.equal(request?.path, '/terminal/stop')
  const body = request?.body as Record<string, unknown>
  assert.equal(body.id, handle.id); assert.equal(body.mode, 'graceful')
  assert.equal(body.workspaceId, handle.target.workspaceId); assert.equal(body.agentId, handle.target.agentId); assert.equal(body.slot, handle.target.slot)
  assert.equal(typeof body.requestId, 'string'); assert.equal(body.cursor, undefined)
})


test('快照轮询错误后恢复，相同游标仍更新状态，结束后停止请求', async t => {
  t.after(() => setRest(undefined))
  const snapshot = { text: 'hello', cursor: 'v1', connected: true, writable: true, cols: 80, rows: 24, cursorX: 1, cursorY: 0 }
  let calls = 0; const frames: TerminalFrame[] = []; const rendered: string[] = []; const errors: string[] = []
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('快照模式不能使用流') })
  setRest(async <T>(path: string, options?: { method?: string }) => {
    assert.equal(path, `/terminal/state?id=${handle.id}`); assert.equal(options?.method, 'GET')
    calls++
    if (calls === 1) throw new Error('temporary')
    return { ...snapshot, connected: calls === 2, writable: calls === 2, ended: calls === 3, message: calls === 3 ? '结束' : undefined } as T
  })
  const client = new TerminalClient(handle, { reset() { assert.fail('快照不应重置流') }, snapshot: value => { rendered.push(value.text) }, frame: frame => { frames.push(frame) }, error: message => { errors.push(message) } }, 'snapshot')
  await client.read()
  assert.equal(calls, 3); assert.equal(errors.length, 1); assert.deepEqual(rendered, ['hello'])
  assert.deepEqual(frames.map(frame => frame.type), ['state', 'state', 'end'])
  assert.deepEqual(frames.filter(frame => frame.type === 'state').map(frame => frame.connected), [true, false])
})
test('关闭时中止快照等待，迟到响应不得更新界面', async t => {
  t.after(() => setRest(undefined))
  let finish!: (value: unknown) => void; let started!: () => void; let updates = 0
  const pending = new Promise(resolve => { finish = resolve }), entered = new Promise<void>(resolve => { started = resolve })
  setRest(async <T>(path: string) => { if (path === '/terminal/close') return { closed: true } as T; started(); return await pending as T })
  const client = new TerminalClient(handle, { reset() {}, snapshot() { updates++ }, frame() { updates++ }, error() { updates++ } }, 'snapshot')
  const reading = client.read(); await entered; client.close(); await reading
  finish({ cursor: 'late', text: 'late', connected: true, writable: true, cols: 80, rows: 24, cursorX: 0, cursorY: 0 })
  await new Promise(resolve => setImmediate(resolve)); assert.equal(updates, 0)
})
test('未知传输模式安全拒绝，不访问终端输出', async t => {
  let error = ''
  t.mock.method(globalThis, 'fetch', async () => { assert.fail('未知模式不能请求流') })
  const client = new TerminalClient(handle, { reset() {}, frame() {}, error: message => { error = message } }, 'future-mode' as never)
  await client.read(); assert.match(error, /传输模式未知/)
})
test('xterm 只呈现受限 SGR，过滤其他控制序列并恢复光标', async t => {
  const terminal = new headless.Terminal({ cols: 20, rows: 5, allowProposedApi: true })
  t.after(() => terminal.dispose())
  const snapshot = { text: 'first\nred', ansiText: 'first\x1b]0;hidden title\x07\x1bPignored\x1b\\\n\x1b[2J\x1b[0;1;38;5;196;48;2;4;5;6m红色\x1b[0m\x1b[38;5;999m plain\x9d8;;url\x9c\x1b[?1049h', cursor: '1', connected: true, writable: true, cols: 20, rows: 5, cursorX: 2, cursorY: 1 }
  const titles: string[] = []; terminal.onTitleChange(title => titles.push(title))
  await new Promise<void>(resolve => terminal.write(snapshotDisplay(snapshot, terminal.cols, terminal.rows), resolve))
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), 'first')
  const line = terminal.buffer.active.getLine(1)
  assert.equal(line?.translateToString(true), '红色 plain')
  assert.equal(line?.getCell(0)?.getFgColor(), 196)
  assert.equal(line?.getCell(0)?.getBgColor(), 0x040506)
  assert(line?.getCell(0)?.isBold())
  assert(line?.getCell(4)?.isFgDefault())
  assert.equal(terminal.buffer.active.type, 'normal')
  assert.deepEqual(titles, [])
  assert.equal(terminal.buffer.active.cursorX, 2); assert.equal(terminal.buffer.active.cursorY, 1)
  const legacy = { ...snapshot, ansiText: undefined, text: '\x1b[31mplain\x1b[0m' }
  await new Promise<void>(resolve => terminal.write(snapshotDisplay(legacy, terminal.cols, terminal.rows), resolve))
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), 'plain')
  assert(terminal.buffer.active.getLine(0)?.getCell(0)?.isFgDefault())
})

test('只读视口扩大后即使远端游标不变也重新绘制完整行', async t => {
  t.after(() => setRest(undefined))
  const terminal = new headless.Terminal({ cols: 5, rows: 2, allowProposedApi: true })
  t.after(() => terminal.dispose())
  let calls = 0; let renders = 0
  const snapshot = { text: 'abcdefgh', cursor: 'same', connected: true, writable: false, cols: 20, rows: 2, cursorX: 0, cursorY: 0 }
  setRest(async <T>() => ({ ...snapshot, ended: ++calls === 2 } as T))
  const client = new TerminalClient(handle, {
    reset() {}, error: message => assert.fail(message), frame() {},
    snapshot: async value => {
      await new Promise<void>(resolve => terminal.write(snapshotDisplay(value, terminal.cols, terminal.rows), resolve))
      if (++renders === 1) { terminal.resize(20, 2); client.invalidateSnapshot() }
    },
  }, 'snapshot')
  await client.read()
  assert.equal(renders, 2); assert.equal(calls, 2)
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), 'abcdefgh')
})

test('过期视图或失效登录停止轮询并提示重新打开', async t => {
  t.after(() => setRest(undefined))
  for (const [status, code] of [[410, 'terminal_gone'], [401, 'login_required'], [409, 'stale_login']] as const) {
    let calls = 0; const frames: TerminalFrame[] = []
    setRest(async () => { calls++; throw new Error(`${status}: ${JSON.stringify({ error: { code, message: '已失效' } })}`) })
    const client = new TerminalClient(handle, { reset() {}, snapshot() { assert.fail('不能绘制') }, error: message => assert.fail(message), frame: value => { frames.push(value) } }, 'snapshot')
    await client.read(); client.action({ action: 'input', data: 'not sent' })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(calls, 1); assert.equal(frames.length, 1)
    assert.equal(frames[0]?.type, 'end'); assert.match((frames[0] as { message: string }).message, /重新打开/)
  }
})

test('远端屏幕宽于本地视口时不换行或滚动', async () => {
  const terminal = new headless.Terminal({ cols: 5, rows: 2, allowProposedApi: true })
  const snapshot = { text: 'abcdefgh\nsecond line', cursor: '1', connected: true, writable: true, cols: 20, rows: 2, cursorX: 0, cursorY: 0 }
  await new Promise<void>(resolve => terminal.write(snapshotDisplay(snapshot, terminal.cols, terminal.rows), resolve))
  assert.equal(terminal.buffer.active.baseY, 0)
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true)?.slice(0, 4), 'abcd')
  assert.equal(terminal.buffer.active.getLine(1)?.translateToString(true)?.slice(0, 4), 'seco')
  terminal.dispose()
})
