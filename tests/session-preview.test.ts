import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parsePreviews, previewCommand } from '../src/host/session-preview.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { initPacket } from './fixtures/coder-init.ts'
import { Auth } from '../src/host/auth.ts'
import { TerminalBroker } from '../src/host/terminal-broker.ts'
import { WORKSPACE, AGENT, TEST_TOKEN, startMock } from './fixtures/mock-coder.ts'
const b64 = (value: string) => Buffer.from(value).toString('base64')
const wrap = (rows: string) => `noise\nDSH_PREVIEW_abc\n${rows}\nDSH_PREVIEW_END_abc\n`
test('preview framing preserves multiline Unicode, directory and activity without interpreting task state', () => {
  const preview = parsePreviews(wrap(`9|${b64('/workspace/项目')}|1780000000|${b64('已完成\n❯ <script>\x1b[31m中文')}|0`), 'abc')
  assert.deepEqual(preview, [{ slot: 9, directory: '/workspace/项目', activityAt: 1780000000000, text: '已完成\n❯ <script>中文' }])
  assert.deepEqual(parsePreviews(wrap(''), 'abc'), [])
  assert.equal(parsePreviews(wrap('3||0||1'), 'abc')[0]?.error, '暂时无法截取终端输出。')
})
test('preview rejects missing boundaries, invalid encoding, unknown and duplicate slots', () => {
  for (const rows of ['10||0||0', '1|!|0||0', '1||wat||0', '1||0||0\n1||0||0', `1||0|${'a'.repeat(7000)}|0`]) assert.throws(() => parsePreviews(wrap(rows), 'abc'))
  assert.throws(() => parsePreviews('DSH_PREVIEW_abc\n', 'abc'))
})
test('screen probe stays compact and never attaches, starts a launcher, sends keys or resizes', () => {
  const command = previewCommand(configDefaults(), 'a'.repeat(32))
  assert(initPacket(command).length - 2 < 1200, String(initPacket(command).length - 2))
  assert(command.includes('capture-pane')); assert(command.includes('tail -c 3072'))
  assert(!/attach-session|send-keys|resize|exec cc|kill-/.test(command))
  assert(command.includes('"=$s:"'))
})
test('preview endpoint authorizes target and captures without opening an interactive attachment', async t => {
  const mock = await startMock(), config = configDefaults()
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config), context = { mock, auth, broker }
  t.after(async () => { broker.dispose(); auth.dispose(); await mock.close() })
  const previews = await context.broker.sessionPreviews(WORKSPACE, AGENT)
  assert.equal(previews.length, 1); assert.match(previews[0]!.text, /合成测试/)
  assert.equal(context.mock.messages.length, 0)
  assert.equal(context.mock.commands.filter(command => command.includes('capture-pane')).length, 1)
  assert(!context.mock.commands.some(command => command.includes('attach-session')))
  await context.broker.sessionPreviews(WORKSPACE, AGENT)
  assert.equal(context.mock.commands.length, 2, 'socket resolution and cached screen snapshots each share one read')
  await context.auth.logout()
  await assert.rejects(context.broker.sessionPreviews(WORKSPACE, AGENT))
})
