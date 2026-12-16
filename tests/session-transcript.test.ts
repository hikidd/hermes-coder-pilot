import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseTranscript, transcriptCommand, transcriptOptions } from '../src/host/session-transcript.ts'
import { configDefaults } from '../src/host/session-discovery.ts'
import { TOOL_DEFINITIONS } from '../src/host/tools.ts'

const nonce = '10000000000000000000000000000000'
const sessionId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const frame = (value: unknown) => `\r\nDSH_TRANSCRIPT_${nonce}\r\n${Buffer.from(JSON.stringify(value)).toString('base64')}\r\nDSH_TRANSCRIPT_END_${nonce}\r\n`

test('transcript 分页参数有界且默认读取最近 40 条', () => {
  const options = transcriptOptions({})
  assert.deepEqual(options, { limit: 40, maxBytes: 16384, offset: undefined, textOffset: 0, sessionId: undefined })
  assert.throws(() => transcriptOptions({ limit: 101 }), { code: 'invalid_number' })
  assert.throws(() => transcriptOptions({ maxBytes: 1023 }), { code: 'invalid_number' })
  assert.throws(() => transcriptOptions({ offset: -1 }), { code: 'invalid_number' })
  assert.throws(() => transcriptOptions({ textOffset: 1 }), { code: 'transcript_offset' })
  assert.throws(() => transcriptOptions({ sessionId: '../file' }), { code: 'invalid_id' })
  const probe = transcriptCommand(configDefaults({ tmuxSocket: 'claude' }), 3, nonce, options)
  assert(Buffer.byteLength(probe.command) < 900)
  assert(probe.input.lines.every(line => line.length <= 768))
  assert(!probe.command.includes('/proc/') && !probe.command.includes('attach-session'))
})

test('transcript 响应拒绝超限、坏帧、停滞分页和替换的会话', () => {
  const options = transcriptOptions({ offset: 0, maxBytes: 1024, sessionId })
  const page = { sessionId, totalCount: 1, offset: 0, textOffset: 0, nextOffset: null, nextTextOffset: 0,
    skippedLines: 0, truncated: false, records: [{ index: 0, role: 'assistant', text: '一条回复', toolResultTruncated: false }] }
  assert.deepEqual(parseTranscript(frame(page), nonce, options), page)
  assert.throws(() => parseTranscript(frame(page), `${nonce}1`, options), { code: 'transcript_format' })
  assert.throws(() => parseTranscript(frame({ ...page, nextOffset: 0 }), nonce, options), { code: 'transcript_format' })
  assert.throws(() => parseTranscript(frame({ ...page, padding: 'x'.repeat(1200) }), nonce, options), { code: 'transcript_format' })
  assert.throws(() => parseTranscript(frame({ ...page, sessionId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb' }), nonce, options), { code: 'transcript_changed' })
  assert.throws(() => parseTranscript(frame({ error: 'transcript_dependency' }), nonce, options), { code: 'transcript_dependency' })
})

test('工具描述将 transcript 设为内容读取首选，保留 PTY 交互入口', () => {
  const transcript = TOOL_DEFINITIONS.find(tool => tool.name === 'coder_read_transcript')!
  const output = TOOL_DEFINITIONS.find(tool => tool.name === 'coder_read_output')!
  assert.match(transcript.description, /任务结果时优先/)
  assert.match(output.description, /仅用于判断.*交互状态/)
  assert.match(output.description, /优先用 coder_read_transcript/)
  assert.equal(transcript.parameters.additionalProperties, false)
  assert.deepEqual(transcript.parameters.required, ['workspaceId', 'agentId', 'slot'])
})
