import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TOOL_DEFINITIONS, executeTool } from '../src/host/tools.ts'
import { controlContext, owner, signal, target } from './fixtures/control-context.ts'

const expected = ['coder_list_workspaces', 'coder_list_sessions', 'coder_start_session', 'coder_read_output', 'coder_read_transcript', 'coder_send_task', 'coder_interrupt', 'coder_send_keys', 'coder_stop_session', 'coder_upload_file', 'coder_download_file']

test('Hermes 工具共用登录、共享输入并保持调用者去重', async t => {
  const c = await controlContext(); t.after(c.close)
  assert.deepEqual(TOOL_DEFINITIONS.map(tool => tool.name).sort(), [...expected].sort())
  for (const tool of TOOL_DEFINITIONS) {
    const slot = tool.parameters.properties.slot
    if (slot) assert.deepEqual(slot.enum, [1, 2, 3, 4, 5, 6, 7, 8, 9], tool.name)
  }
  const read = await executeTool(c.control, 'coder_read_output', target, owner, signal()) as { nextCursor: string; inputCursor: string; control: { hermesAllowed: boolean } }
  assert.equal(read.control.hermesAllowed, true)
  const args = { ...target, requestId: 'request-01', task: 'implement the feature', cursor: read.inputCursor }
  const first = await executeTool(c.control, 'coder_send_task', args, owner, signal()) as { delivery: string }
  assert.equal(first.delivery, 'sent')
  assert.deepEqual(await executeTool(c.control, 'coder_send_task', args, owner, signal()), first)
  const other = await executeTool(c.control, 'coder_interrupt', { ...target, requestId: 'other-interrupt' }, 'hermes-conversation-two', signal()) as { delivery: string }
  assert.equal(other.delivery, 'sent')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(c.mock.messages.filter(frame => frame.data === 'implement the feature\r').length, 1)
  const ninth = { ...target, slot: 9 }
  const started = await executeTool(c.control, 'coder_start_session', ninth, owner, signal()) as { session: { slot: number; exists: boolean } }
  assert.equal(started.session.slot, 9)
  assert.equal(started.session.exists, true)
})

test('Hermes 工具拒绝伪造参数、匿名调用与任意控制序列', async t => {
  const c = await controlContext(); t.after(c.close)
  for (const [name, args, caller, code] of [
    ['coder_read_output', { ...target, owner: 'fake' }, owner, 'invalid_args'],
    ['coder_read_output', { ...target, slot: 10 }, owner, 'invalid_args'],
    ['coder_send_keys', { ...target, requestId: 'invalid-key', cursor: 'old', key: '\x1b[B', intent: 'answer' }, owner, 'invalid_args'],
    ['coder_stop_session', { ...target, requestId: 'invalid-stop', mode: 'restart' }, owner, 'invalid_args'],
    ['coder_upload_file', { path: '/nonexistent' }, '', 'owner_required'],
    ['coder_download_file', { url: 'https://dump.kidd.one/example' }, '', 'owner_required'],
  ] as const) {
    const result = await executeTool(c.control, name, args, caller, signal()) as { error: { code: string } }
    assert.equal(result.error.code, code)
  }
})

test('Hermes 文件工具使用 Coder 登录并校验 Host 路径和服务 URL', async t => {
  const c = await controlContext(); t.after(c.close)
  const cases = [
    ['coder_upload_file', { path: 'relative.txt' }, 'invalid_file_path'],
    ['coder_download_file', { url: 'https://img.kidd.one/legacy.txt' }, 'invalid_file_url'],
  ] as const
  for (const [name, args, code] of cases) {
    const result = await executeTool(c.control, name, args, owner, signal()) as { error: { code: string } }
    assert.equal(result.error.code, code)
  }
  await c.auth.logout()
  for (const [name, args] of cases) {
    const result = await executeTool(c.control, name, args, owner, signal()) as { error: { code: string } }
    assert.equal(result.error.code, 'login_required')
  }
  for (const name of ['coder_upload_file', 'coder_send_task']) {
    const definition = TOOL_DEFINITIONS.find(tool => tool.name === name)
    assert.ok(definition)
    for (const text of ['Authorization: Bearer <密码>', '15 分钟', 'oneshot', '/tmp/<原文件名>', '复用本地文件']) {
      assert.ok(definition.description.includes(text))
    }
    assert(!JSON.stringify(definition.parameters).includes('Authorization'))
  }
  assert(!JSON.stringify(TOOL_DEFINITIONS).includes('UPLOAD_KEY'))
})
