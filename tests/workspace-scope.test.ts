import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { Auth } from '../src/host/auth.ts'
import { CoderApi } from '../src/host/coder-api.ts'
import { USER } from './fixtures/mock-coder.ts'
import { TerminalBroker } from '../src/host/terminal-broker.ts'
import { SessionControl } from '../src/host/session-control.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { createRoutes } from '../src/host/routes.ts'
import { ROUTES, type WorkspacePage } from '../src/shared/contracts.ts'
import { startMock, TEST_TOKEN, workspaceData } from './fixtures/mock-coder.ts'

async function setup(userFilter: 'supported' | 'rejected' | 'owned' = 'supported') {
  const owned = workspaceData()
  const shared = ['aidp-1', 'aipm-1', 'coze-2'].map((name, index) => ({ ...workspaceData(randomUUID(), name, index ? 'stopped' : 'running'), owner_name: 'sunguanjun2' }))
  const other = { ...workspaceData(randomUUID(), 'other-team'), owner_name: 'other-user' }
  for (const workspace of shared) workspace.latest_build.resources[0]!.agents[0]!.id = randomUUID()
  const mock = await startMock({ userFilter, workspaces: [owned, ...shared, other], sharedWorkspaceIds: shared.map(workspace => workspace.id), agentIds: shared.flatMap(workspace => workspace.latest_build.resources.flatMap(resource => resource.agents.map(agent => agent.id))) })
  const config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config)
  const control = new SessionControl(auth, broker)
  return { auth, broker, control, owned, shared, other, mock, close: async () => { control.dispose(); broker.dispose(); auth.dispose(); await mock.close() } }
}

test('workspace route defaults to mine including shared workspaces; all, search and pagination remain available', async t => {
  const c = await setup(); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.workspaces)!
  const get = async (query = '') => {
    const response = await route.fetch(new Request(`http://dsh${ROUTES.workspaces}${query}`))
    assert.equal(response.status, 200)
    return await response.json() as WorkspacePage
  }
  const page = await get()
  assert.equal(page.count, 4)
  assert.deepEqual(page.workspaces.map(workspace => workspace.id), [c.owned.id, ...c.shared.map(workspace => workspace.id)])
  assert.equal(page.workspaces[1]?.owner, 'sunguanjun2')
  assert.deepEqual((await get('?scope=mine')).workspaces, page.workspaces)
  const all = await get('?scope=all')
  assert.equal(all.count, 5)
  assert.equal(all.workspaces.at(-1)?.id, c.other.id)
  assert.deepEqual((await get('?search=coze')).workspaces.map(workspace => workspace.name), ['coze-2'])
  const next = await get('?offset=1')
  assert.equal(next.offset, 1); assert.equal(next.count, 4); assert.equal(next.limit, 50)
  assert.deepEqual(next.workspaces.map(workspace => workspace.id), c.shared.map(workspace => workspace.id))
  assert.equal((await get('?scope=mine&search=coze')).count, 1)
  assert.equal((await get('?scope=mine&search=other-team')).count, 0)
  assert.equal(c.mock.commands.length, 0)
  c.mock.invalidate()
  assert.equal((await route.fetch(new Request(`http://dsh${ROUTES.workspaces}`))).status, 401)
})

test('session control defaults to owned and shared targets while all includes other accessible targets', async t => {
  const c = await setup(); t.after(c.close)
  const page = await c.control.workspaces('', 0, new AbortController().signal)
  assert.equal(page.count, 4)
  assert.deepEqual(page.workspaces.filter(workspace => workspace.owner === 'sunguanjun2').map(workspace => workspace.name), ['aidp-1', 'aipm-1', 'coze-2'])
  const mine = await c.control.workspaces('', 0, new AbortController().signal, 'mine')
  assert.deepEqual(mine.workspaces, page.workspaces)
  const all = await c.control.workspaces('', 0, new AbortController().signal, 'all')
  assert.equal(all.count, 5)
  assert.equal(all.workspaces.at(-1)?.id, c.other.id)
  assert.equal(c.mock.commands.length, 0)
})

for (const mode of ['rejected', 'owned'] as const) test(`explicit shared query recovers aidp-1 when user filter is ${mode}; its own agent yields sessions and previews`, async t => {
  const c = await setup(mode); t.after(c.close)
  const routes = createRoutes(c.auth, c.broker, c.control)
  const list = await routes.find(route => route.path === ROUTES.workspaces)!.fetch(new Request(`http://dsh${ROUTES.workspaces}`))
  const page = await list.json() as WorkspacePage
  assert.equal(list.status, 200); assert.equal(page.count, 4)
  const workspace = page.workspaces.find(workspace => workspace.name === 'aidp-1')!
  assert(workspace); assert.equal(workspace.owner, 'sunguanjun2')
  assert(c.mock.workspaceQueries.some(query => query.q === `shared_with_user:${USER}`))
  if (mode === 'rejected') assert(c.mock.workspaceQueries.some(query => query.q === 'owner:me'))
  const agent = workspace.agents[0]!
  const query = new URLSearchParams({ workspaceId: workspace.id, agentId: agent.id })
  const sessions = await routes.find(route => route.path === ROUTES.sessions)!.fetch(new Request(`http://dsh${ROUTES.sessions}?${query}`))
  assert.equal(sessions.status, 200); assert.equal((await sessions.json())[0].exists, true)
  const previews = await routes.find(route => route.path === ROUTES.previews)!.fetch(new Request(`http://dsh${ROUTES.previews}?${query}`))
  assert.equal(previews.status, 200); assert((await previews.json())[0].text.includes('合成测试'))
  assert(c.mock.ptyRequests.every(request => request.agentId === agent.id))
  assert.equal(c.mock.messages.length, 0)
  assert(c.mock.commands.every(command => !command.includes('attach-session') && !command.includes('send-keys') && !command.includes('exec cc')))
})

test('merged personal and shared lists paginate after deduplication, including group shares on modern Coder', async t => {
  const owned = Array.from({ length: 53 }, (_, index) => workspaceData(randomUUID(), `owned-${index}`))
  const shared = Array.from({ length: 56 }, (_, index) => ({ ...workspaceData(randomUUID(), `shared-${index}`), owner_name: 'other-user' }))
  const group = { ...workspaceData(randomUUID(), 'group-project'), owner_name: 'group-owner' }
  const mock = await startMock({ workspaces: [...owned, ...shared, group], sharedWorkspaceIds: [owned[0]!.id, ...shared.map(workspace => workspace.id)], groupSharedWorkspaceIds: [group.id] }); t.after(() => mock.close())
  const api = new CoderApi(mock.url, TEST_TOKEN)
  const first = await api.workspaces('mine', '', 0), second = await api.workspaces('mine', '', 50), third = await api.workspaces('mine', '', 100)
  assert.equal(first.count, 110); assert.equal(second.count, 110); assert.equal(third.count, 110)
  assert.deepEqual([...first.workspaces, ...second.workspaces, ...third.workspaces].map(workspace => workspace.id), [...owned, ...shared, group].map(workspace => workspace.id))
  assert(mock.workspaceQueries.some(query => query.q.startsWith('shared_with_user:') && query.offset === 50))
  assert.equal((await api.workspaces('mine', 'group-project', 0)).count, 1)
})

test('legacy Coder without sharing still lists owned workspaces; denied sharing never becomes an empty success', async t => {
  const legacy = await startMock({ userFilter: 'rejected', sharedStatus: 400 }); t.after(() => legacy.close())
  assert.equal((await new CoderApi(legacy.url, TEST_TOKEN).workspaces('mine', '', 0)).count, 3)
  const denied = await startMock({ sharedStatus: 403 }); t.after(() => denied.close())
  await assert.rejects(new CoderApi(denied.url, TEST_TOKEN).workspaces('mine', '', 0), /没有执行此操作的权限/)
})
