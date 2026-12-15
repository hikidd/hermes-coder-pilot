import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { Workspace, Agent } from '../src/shared/contracts.ts'
import { orderedWorkspaces, previewAgent, workspaceAttention } from '../src/client/workbench.ts'
const agent: Agent = { id: 'agent', name: 'main', status: 'connected', os: 'linux', arch: 'amd64', directory: '/workspace', expandedDirectory: '/workspace', lifecycle: 'ready' }
const workspace = (changes: Partial<Workspace> = {}): Workspace => ({ id: 'workspace', name: 'dev', owner: 'demo', template: 'linux', status: 'running', healthy: true, build: 1, updatedAt: '', agents: [agent], ...changes })
test('workbench attention uses only actual environment facts, never creates task approvals', () => {
  assert.deepEqual(workspaceAttention([workspace()]), [])
  assert.deepEqual(workspaceAttention([workspace({ status: 'stopped' }), workspace({ status: 'starting' })]), [])
  assert.equal(workspaceAttention([workspace({ status: 'failed', healthy: false, agents: [] })])[0]?.kind, 'failure')
  const unhealthy = workspaceAttention([workspace({ healthy: false })])[0]!
  assert.equal(unhealthy.kind, 'health'); assert.match(unhealthy.title, /核对/); assert.match(unhealthy.description, /不将其当作任务失败或等待批准/)
  assert.equal(workspaceAttention([workspace({ agents: [] })])[0]?.kind, 'agent')
  assert.equal(workspaceAttention([workspace({ agents: [{ ...agent, status: 'disconnected' }] })])[0]?.kind, 'agent')
  assert.deepEqual(workspaceAttention([workspace({ agents: [{ ...agent, status: 'disconnected' }, agent] })]), [])
})
test('card auto-discovery requires a single connected Linux agent; multi-agent always requires explicit selection', () => {
  assert.equal(previewAgent(workspace()), agent)
  for (const value of [workspace({ status: 'stopped' }), workspace({ agents: [] }), workspace({ agents: [agent, { ...agent, id: 'second' }] }), workspace({ agents: [{ ...agent, status: 'disconnected' }] }), workspace({ agents: [{ ...agent, os: 'windows' }] })]) assert.equal(previewAgent(value), undefined)
})
test('workbench order focuses available environments without deleting or mutating other workspaces', () => {
  const values = [workspace({ id: 'stopped', status: 'stopped' }), workspace({ id: 'failed', status: 'failed' }), workspace({ id: 'starting', status: 'starting' }), workspace({ id: 'running' }), workspace({ id: 'running2' })]
  const before = [...values]
  const result = orderedWorkspaces(values)
  assert.deepEqual(result.map(value => value.id), ['running', 'running2', 'starting', 'failed', 'stopped'])
  assert.deepEqual(values, before); assert.equal(result.length, 5)
  assert.equal(workspaceAttention(values)[0]?.workspace.id, 'failed')
})
