import { test } from 'node:test'
import assert from 'node:assert/strict'
import { request } from 'node:http'
import { mkdtemp, readFile, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { parseTerminalConfig, startBridge } from '../src/host/server.ts'
import { FileCredentialStore } from '../src/host/credential-store.ts'
import { ROUTES } from '../src/shared/contracts.ts'
import { AGENT, WORKSPACE, TEST_TOKEN, startMock } from './fixtures/mock-coder.ts'

const secret = 'synthetic-bridge-secret'
const first = 'a'.repeat(64), second = 'b'.repeat(64)
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'coder-pilot-'))
  const socket = join(directory, 'host.sock')
  const bridge = await startBridge({ socket, stateDir: join(directory, 'state'), secret })
  return { directory, socket, close: async () => { await bridge.stop(); await rm(directory, { recursive: true, force: true }) } }
}
function call(socket: string, path: string, options: { method?: string; body?: string; context?: string; owner?: string; auth?: string; type?: string } = {}) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = request({ socketPath: socket, path, method: options.method ?? 'GET', headers: { authorization: options.auth ?? `Bearer ${secret}`, 'x-coder-pilot-context': options.context ?? first, ...(options.owner ? { 'x-coder-pilot-owner': options.owner } : {}), ...(options.body !== undefined ? { 'content-type': options.type ?? 'application/json' } : {}) } }, res => {
      const chunks: Buffer[] = []; res.on('data', chunk => chunks.push(chunk)); res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString() }))
    })
    req.on('error', reject); req.end(options.body)
  })
}
test('私有 socket 认证、方法、上下文与 JSON 限制', async t => {
  const bridge = await setup(); t.after(bridge.close)
  assert.equal((await stat(bridge.socket)).mode & 0o777, 0o600)
  assert.equal((await call(bridge.socket, '/health', { auth: 'Bearer wrong' })).status, 401)
  const health = await call(bridge.socket, '/health'); assert.deepEqual(Object.keys(JSON.parse(health.text)).sort(), ['pid', 'protocol', 'ready'])
  assert.equal((await call(bridge.socket, ROUTES.state, { context: '../x' })).status, 400)
  assert.equal((await call(bridge.socket, '/missing')).status, 404)
  assert.equal((await call(bridge.socket, ROUTES.state, { method: 'POST', body: '{}' })).status, 405)
  assert.equal((await call(bridge.socket, ROUTES.state, { method: 'HEAD' })).status, 405)
  assert.equal((await call(bridge.socket, ROUTES.login, { method: 'POST', body: '{' })).status, 400)
  assert.equal((await call(bridge.socket, ROUTES.login, { method: 'POST', body: '{}', type: 'text/plain' })).status, 415)
  assert.equal((await call(bridge.socket, ROUTES.login, { method: 'POST', body: 'x'.repeat(25 * 1024) })).status, 413)
  const defs = JSON.parse((await call(bridge.socket, '/internal/tool-definitions')).text)
  assert.equal(defs.length, 11); assert(!JSON.stringify(defs).includes(secret))
  assert.equal((await call(bridge.socket, '/internal/tools/coder_list_workspaces', { method: 'POST', body: '{}' })).status, 403)
  const invalid = await call(bridge.socket, '/internal/tools/coder_list_workspaces', { method: 'POST', owner: 'conversation', body: '{"owner":"forged"}' })
  assert.equal(JSON.parse(invalid.text).error.code, 'invalid_args')
})
test('私有 socket 验证文件上传与已打开的终端都要求有效 Coder 登录', async t => {
  const bridge = await setup(); t.after(bridge.close)
  const path = join(bridge.directory, 'upload.txt')
  await writeFile(path, 'synthetic')
  const url = 'https://dump.kidd.one/synthetic.txt'
  const password = 'synthetic-password'
  const mock = await startMock(); t.after(mock.close)
  const fetch = globalThis.fetch
  const upload = t.mock.fn(async () => new Response(`${url}\nPassword: ${password}\n`))
  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    if (new URL(input.toString()).origin === mock.url) return fetch(input, init)
    return upload()
  })
  const login = JSON.stringify({ url: mock.url, token: TEST_TOKEN })
  assert.equal((await call(bridge.socket, ROUTES.login, { method: 'POST', body: login })).status, 200)
  const uploadFile = (path: string) => call(bridge.socket, '/internal/tools/coder_upload_file', {
    method: 'POST', owner: 'conversation', body: JSON.stringify({ path }),
  })
  const result = await uploadFile(path)
  assert.equal(result.status, 200)
  assert.deepEqual(JSON.parse(result.text), {
    filename: 'upload.txt', bytes: 9, url, password, expiresInHours: 0.25,
    message: '上传成功，下载链接将在 15 分钟后过期。',
  })
  assert.equal(JSON.parse((await uploadFile(join(bridge.directory, 'missing.txt'))).text).error.code, 'transfer_failed')
  const readTerminal = () => call(bridge.socket, '/internal/tools/coder_read_output', {
    method: 'POST', owner: 'conversation', body: JSON.stringify({ workspaceId: WORKSPACE, agentId: AGENT, slot: 1 }),
  })
  assert.equal(JSON.parse((await readTerminal()).text).connected, true)
  mock.invalidate()
  assert.equal(JSON.parse((await uploadFile(path)).text).error.code, 'coder_401')
  assert.equal(JSON.parse((await readTerminal()).text).error.code, 'coder_401')
  assert.equal(upload.mock.callCount(), 1)
})

test('凭证独立、原子保存并在注销后清除', async t => {
  const bridge = await setup(); const mock = await startMock(); t.after(async () => { await bridge.close(); await mock.close() })
  const login = JSON.stringify({ url: mock.url, token: TEST_TOKEN, remember: true })
  assert.equal((await call(bridge.socket, ROUTES.login, { method: 'POST', body: login })).status, 200)
  const state = await call(bridge.socket, ROUTES.state)
  assert.equal(JSON.parse(state.text).authenticated, true); assert(!state.text.includes(TEST_TOKEN))
  assert.equal(JSON.parse((await call(bridge.socket, ROUTES.state, { context: second })).text).authenticated, false)
  const credential = join(bridge.directory, 'state', first, 'credential.json')
  assert.equal((await stat(join(bridge.directory, 'state', first))).mode & 0o777, 0o700)
  assert.equal((await stat(credential)).mode & 0o777, 0o600)
  assert.equal(JSON.parse(await readFile(credential, 'utf8')).payload.token, TEST_TOKEN)
  const result = await call(bridge.socket, '/internal/tools/coder_list_workspaces', { method: 'POST', owner: 'conversation-one', body: '{}' })
  assert.equal(JSON.parse(result.text).workspaces.length, 3)
  assert.equal((await call(bridge.socket, ROUTES.logout, { method: 'POST', body: '{}' })).status, 200)
  await assert.rejects(stat(credential), { code: 'ENOENT' })
})
test('daemon 重启后恢复持久凭证并撤销旧终端句柄', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-restart-'))
  const socket = join(directory, 'host.sock'), stateDir = join(directory, 'state')
  const mock = await startMock(); let bridge = await startBridge({ socket, stateDir, secret })
  t.after(async () => { await bridge.stop(); await mock.close(); await rm(directory, { recursive: true, force: true }) })
  await call(socket, ROUTES.login, { method: 'POST', body: JSON.stringify({ url: mock.url, token: TEST_TOKEN, remember: true }) })
  const handle = JSON.parse((await call(socket, ROUTES.open, { method: 'POST', body: JSON.stringify({ workspaceId: WORKSPACE, agentId: AGENT, slot: 1 }) })).text)
  await bridge.stop(); bridge = await startBridge({ socket, stateDir, secret })
  assert.equal(JSON.parse((await call(socket, ROUTES.state)).text).authenticated, true)
  const old = await call(socket, ROUTES.action, { method: 'POST', body: JSON.stringify({ id: handle.id, seq: 1, action: 'input', data: 'must-not-send' }) })
  assert.equal(old.status, 410)
  await call(socket, ROUTES.login, { method: 'POST', body: JSON.stringify({ url: mock.url, token: TEST_TOKEN, remember: false }) })
  await assert.rejects(stat(join(stateDir, first, 'credential.json')), { code: 'ENOENT' })
})
test('credential store 不跟随符号链接并拒绝任意 context', async t => {
  const bridge = await setup(); t.after(bridge.close)
  assert.throws(() => new FileCredentialStore(bridge.directory, '../escape'))
  const store = new FileCredentialStore(bridge.directory, first); await store.write('http://example.invalid', 'private')
  assert.deepEqual(await store.read(), { kind: 'grant', payload: { url: 'http://example.invalid', token: 'private' } })
  await store.delete(); assert.equal(await store.read(), undefined)
  const victim = join(bridge.directory, 'victim'); await writeFile(victim, 'untouched')
  await symlink(victim, join(bridge.directory, first, 'credential.json'))
  await assert.rejects(store.read()); assert.equal(await readFile(victim, 'utf8'), 'untouched')
})
test('可信终端配置经过验证，关闭终端时拒绝工具调用', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-config-'))
  const socket = join(directory, 'host.sock'), stateDir = join(directory, 'state')
  const config = { directory: '/tmp/project', sessionPrefix: 'cc-', tmuxSocket: 'safe', terminals: false }
  assert.deepEqual(parseTerminalConfig(JSON.stringify(config)), config)
  for (const input of ['{', '[]', '{"terminals":"false"}', '{"sessionPrefix":"x;bad"}', '{"unknown":1}']) assert.throws(() => parseTerminalConfig(input))
  await assert.rejects(startBridge({ socket, stateDir, secret, terminalConfig: { directory: '/tmp/;bad' } }))
  const bridge = await startBridge({ socket, stateDir, secret, terminalConfig: config })
  t.after(async () => { await bridge.stop(); await rm(directory, { recursive: true, force: true }) })
  const state = JSON.parse((await call(socket, ROUTES.state)).text)
  assert.equal(state.terminals, false); assert.equal(state.directory, '/tmp/project')
  const tool = await call(socket, '/internal/tools/coder_list_workspaces', { method: 'POST', body: '{}', owner: 'conversation' })
  assert.equal(tool.status, 403); assert.equal(JSON.parse(tool.text).error.code, 'terminals_disabled')
  const mock = await startMock(); t.after(mock.close)
  const login = JSON.stringify({ url: mock.url, token: TEST_TOKEN })
  assert.equal((await call(socket, ROUTES.login, { method: 'POST', body: login })).status, 200)
  const file = await call(socket, '/internal/tools/coder_download_file', { method: 'POST', body: '{"url":"https://example.invalid/file"}', owner: 'conversation' })
  assert.equal(file.status, 200); assert.equal(JSON.parse(file.text).error.code, 'invalid_file_url')
  const anonymous = await call(socket, '/internal/tools/coder_download_file', { method: 'POST', body: '{"url":"https://example.invalid/file"}' })
  assert.equal(anonymous.status, 403); assert.equal(JSON.parse(anonymous.text).error.code, 'owner_required')
})
test('非法环境配置拒绝进程启动', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-config-invalid-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const socket = join(directory, 'host.sock')
  const loader = fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url))
  const source = fileURLToPath(new URL('../src/host/server.ts', import.meta.url))
  for (const config of ['{', '{"sessionPrefix":"bad;command"}']) {
    const child = spawn(process.execPath, ['--import', loader, source], { env: { ...process.env, HERMES_CODER_SOCKET: socket, HERMES_CODER_STATE_DIR: join(directory, 'state'), HERMES_CODER_BRIDGE_SECRET: secret, HERMES_CODER_TERMINAL_CONFIG: config }, stdio: ['ignore', 'ignore', 'ignore'] })
    const [code] = await once(child, 'exit'); assert.equal(code, 1)
    await assert.rejects(stat(socket), { code: 'ENOENT' })
  }
})
test('socket 路径已存在时拒绝覆盖', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-socket-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const socket = join(directory, 'occupied'); await writeFile(socket, 'keep')
  await assert.rejects(startBridge({ socket, stateDir: join(directory, 'state'), secret }))
  assert.equal(await readFile(socket, 'utf8'), 'keep')
})
test('退出时保留替换 socket 的外部文件', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-socket-replaced-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const socket = join(directory, 'host.sock')
  const bridge = await startBridge({ socket, stateDir: join(directory, 'state'), secret })
  await unlink(socket); await writeFile(socket, 'preserve')
  await bridge.stop(); assert.equal(await readFile(socket, 'utf8'), 'preserve')
})
test('SIGTERM 关闭进程并清理自己的 socket', { timeout: 10_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'hermes-process-'))
  const socket = join(directory, 'host.sock')
  const loader = fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url))
  const source = fileURLToPath(new URL('../src/host/server.ts', import.meta.url))
  const child = spawn(process.execPath, ['--import', loader, source], { env: { ...process.env, HERMES_CODER_SOCKET: socket, HERMES_CODER_STATE_DIR: join(directory, 'state'), HERMES_CODER_BRIDGE_SECRET: secret }, stdio: ['ignore', 'pipe', 'pipe'] })
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); await rm(directory, { recursive: true, force: true }) })
  const [ready] = await once(child.stdout, 'data') as [Buffer]
  assert.equal(JSON.parse(ready.toString()).ready, true); assert(!ready.toString().includes(secret))
  assert.equal((await call(socket, '/health')).status, 200)
  const exited = once(child, 'exit'); child.kill('SIGTERM')
  const [code] = await exited; assert.equal(code, 0)
  await assert.rejects(stat(socket), { code: 'ENOENT' })
})
test('终端快照经真实私有 socket 使用 GET，保留登录和 context 隔离', async t => {
  const bridge = await setup(); const mock = await startMock()
  t.after(async () => { await bridge.close(); await mock.close() })
  const path = `${ROUTES.terminalState}?id=11111111-1111-4111-8111-111111111111`
  const anonymous = await call(bridge.socket, path)
  assert.equal(anonymous.status, 401); assert.equal(JSON.parse(anonymous.text).error.code, 'login_required')
  assert.equal((await call(bridge.socket, path, { method: 'POST', body: '{}' })).status, 405)
  const login = JSON.stringify({ url: mock.url, token: TEST_TOKEN })
  for (const context of [first, second]) assert.equal((await call(bridge.socket, ROUTES.login, { method: 'POST', context, body: login })).status, 200)
  const handle = JSON.parse((await call(bridge.socket, ROUTES.open, { method: 'POST', body: JSON.stringify({ workspaceId: WORKSPACE, agentId: AGENT, slot: 1, readonly: true }) })).text)
  const snapshotPath = `${ROUTES.terminalState}?id=${handle.id}`
  const response = await call(bridge.socket, snapshotPath)
  assert.equal(response.status, 200); assert.equal(response.headers['cache-control'], 'no-store')
  const snapshot = JSON.parse(response.text)
  assert.equal(snapshot.connected, true); assert.equal(snapshot.writable, false)
  assert.equal(typeof snapshot.text, 'string'); assert.equal(typeof snapshot.cursor, 'string')
  assert.equal(snapshot.cols, 100); assert.equal(snapshot.rows, 30)
  assert.equal((await call(bridge.socket, snapshotPath, { context: second })).status, 410)
  await call(bridge.socket, ROUTES.close, { method: 'POST', body: JSON.stringify({ id: handle.id }) })
  assert.equal((await call(bridge.socket, snapshotPath)).status, 410)
})

test('终端 NDJSON 在流打开时逐块发送，断开后仍能关闭终端', async t => {
  const bridge = await setup(); const mock = await startMock(); t.after(async () => { await bridge.close(); await mock.close() })
  const loginBody = JSON.stringify({ url: mock.url, token: TEST_TOKEN })
  await call(bridge.socket, ROUTES.login, { method: 'POST', body: loginBody })
  await call(bridge.socket, ROUTES.login, { method: 'POST', body: loginBody, context: second })
  const opened = JSON.parse((await call(bridge.socket, ROUTES.open, { method: 'POST', body: JSON.stringify({ workspaceId: WORKSPACE, agentId: AGENT, slot: 1 }) })).text)
  const foreign = await call(bridge.socket, ROUTES.action, { method: 'POST', context: second, body: JSON.stringify({ id: opened.id, seq: 1, action: 'input', data: 'must-not-send' }) })
  assert.equal(foreign.status, 410)
  const req = request({ socketPath: bridge.socket, path: `${ROUTES.stream}?id=${opened.id}`, headers: { authorization: `Bearer ${secret}`, 'x-coder-pilot-context': first } })
  req.end(); const [response] = await once(req, 'response') as [import('node:http').IncomingMessage]
  assert.match(response.headers['content-type'] ?? '', /application\/x-ndjson/)
  const [chunk] = await once(response, 'data') as [Buffer]; assert.match(chunk.toString(), /"type":"state"/)
  assert.equal(response.complete, false)
  const output = once(response, 'data')
  const input = await call(bridge.socket, ROUTES.action, { method: 'POST', body: JSON.stringify({ id: opened.id, seq: 1, action: 'input', data: 'status\r' }) })
  assert.equal(input.status, 200)
  const [later] = await output as [Buffer]; assert.match(later.toString(), /"type":"output"/)
  response.destroy()
  const closed = await call(bridge.socket, ROUTES.close, { method: 'POST', body: JSON.stringify({ id: opened.id }) })
  assert.equal(closed.status, 200)
})
