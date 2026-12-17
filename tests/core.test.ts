import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { CoderApi, normalizeUrl, normalizeToken, projectWorkspace, readLimited } from '../src/host/coder-api.ts'
import { Auth, type CredentialStore } from '../src/host/auth.ts'
import { configDefaults, discoveryCommand, parseSessions, attachCommand } from '../src/host/session-discovery.ts'
import { ptyUrl } from '../src/host/coder-pty.ts'
import { workspaceData, USER, WORKSPACE, AGENT, startMock, TEST_TOKEN } from './fixtures/mock-coder.ts'
import type { CredentialRecord } from '../src/host/auth.ts'
export function memoryStore() {
  let value: CredentialRecord | undefined
  return { read: async () => value, write: async (url: string, token: string) => { value = { kind: 'grant', payload: { url, token } } }, delete: async () => { value = undefined } } satisfies CredentialStore
}
test('URL normalization preserves deployment subpath and rejects secret/unsafe URLs', () => {
  assert.equal(normalizeUrl(' https://coder.example/a/// '), 'https://coder.example/a')
  for (const url of ['file:///tmp/x', 'https://user:pass@host', 'https://host/?token=x', 'javascript:alert(1)', 'abc', 'https://host/#fragment']) assert.throws(() => normalizeUrl(url))
  assert.equal(normalizeToken(' abc '), 'abc'); for (const token of ['', 'a\nb', 'a b', '密钥']) assert.throws(() => normalizeToken(token))
})
test('projects only necessary workspace fields, including agents', () => {
  const workspace = projectWorkspace(workspaceData())
  assert.equal(workspace.agents[0]?.id, AGENT); assert.equal(workspace.owner, 'demo-user')
  assert(!JSON.stringify(workspace).includes('private-agent-env')); assert(!JSON.stringify(workspace).includes('environment_variables'))
})
test('does not follow authenticated redirects or return upstream bodies', async () => {
  let calls = 0
  const api = new CoderApi('https://example.com/sub', 'private-token', async (url, init) => {
    ++calls; assert.equal(String(url), 'https://example.com/sub/api/v2/users/me'); assert.equal(init?.redirect, 'manual')
    return new Response('secret upstream body', { status: 302, headers: { Location: 'https://evil.invalid' } })
  })
  await assert.rejects(api.user(), error => { assert(!String(error).includes('private-token')); assert(!String(error).includes('secret upstream')); return true })
  assert.equal(calls, 1)
})
test('limits response bodies', async () => { await assert.rejects(readLimited(new Response('12345'), 4)); assert.equal(await readLimited(new Response('汉字'), 12), '汉字') })
test('Coder HTTP auth, pagination, ownership and failure states', async t => {
  const mock = await startMock(); t.after(() => mock.close())
  const api = new CoderApi(mock.url, TEST_TOKEN)
  assert.equal((await api.user()).id, USER); assert.equal((await api.workspaces('mine', '', 0)).count, 3)
  assert.equal((await api.workspaces('all', 'terminal', 0)).count, 1)
  assert.equal((await api.target(WORKSPACE, AGENT)).agent.name, 'main')
  await assert.rejects(api.target(WORKSPACE, randomUUID()))
  mock.invalidate(); await assert.rejects(api.user(), /Token 已失效/)
})
test('remembered credentials restore, session-only login deletes durable record, logout clears', async t => {
  const mock = await startMock(); t.after(() => mock.close()); const store = memoryStore()
  const auth = new Auth(store, configDefaults()); await auth.ready
  assert.equal((await auth.login(mock.url, TEST_TOKEN, true)).remembered, true)
  assert(!JSON.stringify(auth.state()).includes(TEST_TOKEN))
  const restored = new Auth(store, configDefaults()); await restored.ready; assert(restored.state().authenticated)
  await restored.login(mock.url, TEST_TOKEN, false); assert.equal(await store.read(), undefined)
  await restored.logout(); assert(!restored.state().authenticated); auth.dispose(); restored.dispose()
})
test('logout invalidates an in-flight login before its credentials can commit', async () => {
  const store = memoryStore(); let release!: () => void
  const auth = new Auth(store, configDefaults(), (url, token) => new CoderApi(url, token, async () => { await new Promise<void>(resolve => { release = resolve }); return Response.json({ id: USER, username: 'demo' }) }))
  await auth.ready; const login = auth.login('https://example.com', 'token', true)
  await new Promise(resolve => setImmediate(resolve)); const logout = auth.logout(); release()
  await assert.rejects(login); await logout; assert.equal(await store.read(), undefined); assert(!auth.state().authenticated)
})
test('PTY URL uses UUID reconnect + same API origin; inputs cannot select a command', () => {
  const reconnect = randomUUID(); const url = ptyUrl(new CoderApi('https://coder.example/sub', 'secret'), { agentId: AGENT, command: 'fixed', reconnect })
  assert.equal(url.protocol, 'wss:'); assert.equal(url.pathname, `/sub/api/v2/workspaceagents/${AGENT}/pty`); assert.equal(url.searchParams.get('reconnect'), reconnect)
  assert.equal(url.searchParams.has('backend_type'), false, 'Interactive terminals retain the deployment default')
  const probe = ptyUrl(new CoderApi('https://coder.example/sub', 'secret'), { agentId: AGENT, command: 'fixed probe', backendType: 'buffered' })
  assert.equal(probe.searchParams.get('backend_type'), 'buffered')
  assert(!url.href.includes('secret')); assert.throws(() => ptyUrl(new CoderApi('https://example.com', 's'), { agentId: AGENT, command: '', cols: -1 }))
})
test('fixed tmux discovery/attach commands reject arbitrary slot and never use detach -d', () => {
  const config = configDefaults(); const command = attachCommand(config, 1, 'aabbcc', false)
  assert(command.includes('attach-session')); assert(!command.includes(' -d')); assert(!command.includes('cc1')); assert(!command.includes('cd --'))
  assert.throws(() => attachCommand(config, 10 as 1, 'a', false)); assert.throws(() => configDefaults({ sessionPrefix: 'x;evil' }))
  assert(discoveryCommand(config, 'abc').includes('pane_title')); assert(!discoveryCommand(config, 'abc').includes('capture-pane'))
})
test('nine-slot framing decodes real titles and differentiates unavailable from absent', () => {
  const b64 = Buffer.from('\x1b[31m标题\n').toString('base64')
  const sessions = parseSessions(`noise\r\nDSH_BEGIN_abc\r\n1|1|2|${b64}|${b64}|${Buffer.from('claude').toString('base64')}\r\n2|0|0|||\r\n3|0|0|||\r\n4|0|0|||\r\n5|0|0|||\r\n6|0|0|||\r\n7|0|0|||\r\n8|0|0|||\r\n9|1|0|${b64}||\r\nDSH_END_abc`, 'abc')
  assert.deepEqual(sessions.map(session => session.slot), [1, 2, 3, 4, 5, 6, 7, 8, 9]); assert.equal(sessions[0]?.title, '标题'); assert.equal(sessions[0]?.attached, 2); assert.equal(sessions[1]?.exists, false)
  assert.equal(sessions.at(-1)?.title, '标题'); assert.equal(sessions.at(-1)?.exists, true)
  assert.throws(() => parseSessions('garbage', 'abc')); assert.throws(() => parseSessions('DSH_BEGIN_x\nERROR:no_tmux\nDSH_END_x', 'x'))
})
