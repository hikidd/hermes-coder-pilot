import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Auth } from '../../src/host/auth.ts'
import { SessionControl } from '../../src/host/session-control.ts'
import { configDefaults } from '../../src/host/session-discovery.ts'
import { TerminalBroker } from '../../src/host/terminal-broker.ts'
import { executeTool } from '../../src/host/tools.ts'
import { owner, signal, target } from '../fixtures/control-context.ts'
import { TEST_TOKEN, startMock } from '../fixtures/mock-coder.ts'

const sessionId = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const staleSession = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb'

test('通过 Coder PTY 只读当前窗格的完整 transcript，保留原 tmux 状态', { skip: process.platform !== 'linux', timeout: 25_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), 'coder-transcript-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const cwd = join(home, 'example project_single')
  mkdirSync(cwd)
  const sessionDir = join(home, '.claude', 'sessions')
  const projectDir = join(home, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'))
  mkdirSync(sessionDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  const socket = `dsh-transcript-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  tmux('new-session', '-d', '-s', 'claude-1', '-c', cwd, 'sleep', '90')
  t.after(() => tmux('kill-server'))
  const identity = () => tmux('display-message', '-p', '-t', '=claude-1:', '#{pane_pid}|#{window_id}|#{pane_id}|#{session_attached}|#{pane_width}|#{pane_height}')
  const before = identity()
  const [pid, window, pane] = before.split('|')
  const shared = { cwd, tmux: `claude-1:${window}.${pane}`, status: 'working' }
  writeFileSync(join(sessionDir, `${pid}.json`), JSON.stringify({ ...shared, sessionId, updatedAt: 100 }))
  // 两条更新的旧记录均不属于当前窗格树，分别覆盖不存在与仍存活的 PID。
  for (const stalePid of [999999999, process.pid]) {
    writeFileSync(join(sessionDir, `${stalePid}.json`), JSON.stringify({ ...shared, sessionId: staleSession, updatedAt: 900 }))
  }
  writeFileSync(join(projectDir, `${staleSession}.jsonl`), '{"type":"user","message":{"content":"不可读取的旧会话"}}\n')

  const report = '长报告正文，跨页不可丢字。\n'.repeat(175)
  const lines = [
    { type: 'user', message: { content: '请输出完整报告' } },
    { type: 'assistant', message: { content: [{ type: 'thinking', thinking: '隐藏推理不可返回' }, { type: 'text', text: '开始读取' },
      { type: 'tool_use', name: 'Read', input: { file_path: 'report.md', token: '合成秘密不可返回' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: [{ type: 'text', text: '输出'.repeat(900) }, { type: 'image', source: { data: '二进制不可返回' } }] }] } },
    { type: 'attachment', attachment: { path: '附件路径不可返回' } },
    { type: 'assistant', message: { content: report } },
    { type: 'system', content: '系统事件' },
    { type: 'progress', content: '内部进度不可返回' },
    ...Array.from({ length: 40 }, (_, i) => ({ type: 'user', message: { content: `尾部消息 ${i}` } })),
  ]
  const file = join(projectDir, `${sessionId}.jsonl`)
  writeFileSync(file, lines.map(item => JSON.stringify(item)).join('\n') + '\n{坏行\n{尚未写完')

  const mock = await startMock({ realPty: true, initReadChunkBytes: 1200, ptyEnv: { HOME: home } })
  t.after(() => mock.close())
  const config = configDefaults({ tmuxSocket: socket })
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready
  await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config)
  const control = new SessionControl(auth, broker)
  t.after(() => { control.dispose(); broker.dispose(); auth.dispose() })
  const tool = (args: object = {}, caller = owner) => executeTool(control, 'coder_read_transcript', { ...target, ...args }, caller, signal())
  assert.deepEqual(await tool({}, ''), { error: { code: 'owner_required', message: '必须从实际 Hermes 对话调用此工具。' } })
  assert.equal((await tool({ agentId: randomUUID() }) as { error: { code: string } }).error.code, 'wrong_agent')
  assert.equal(mock.commands.length, 0)

  const read = async (args: object = {}) => {
    const page = await tool(args) as Awaited<ReturnType<typeof broker.readTranscript>>
    assert(!('error' in page), JSON.stringify(page))
    return page
  }
  const tail = await read()
  assert.equal(tail.sessionId, sessionId)
  assert.equal(tail.totalCount, 46)
  assert.equal(tail.offset, 6)
  assert.equal(tail.records.length, 40)
  assert.equal(tail.records.at(-1)?.text, '尾部消息 39')
  assert.equal(tail.skippedLines, 2)
  assert.equal(tail.nextOffset, null)
  assert.equal(tail.truncated, true)

  const first = await read({ offset: 0, limit: 4, sessionId })
  assert.deepEqual(first.records.map(entry => entry.role), ['user', 'assistant', 'user', 'attachment'])
  assert.match(first.records[1]!.text, /\[工具调用\] Read \(file_path=report.md, token\)/)
  assert(first.records[2]!.toolResultTruncated)
  for (const text of ['合成秘密', '隐藏推理', '二进制', '附件路径', '不可读取的旧会话']) assert(!JSON.stringify(first).includes(text))
  assert.equal(first.nextOffset, 4)

  let recovered = ''
  let textOffset = 0
  for (let attempt = 0; attempt < 20; attempt++) {
    const page = await read({ offset: 4, textOffset, limit: 1, maxBytes: 1024, sessionId })
    assert.equal(page.records.length, 1)
    assert(Buffer.byteLength(JSON.stringify(page)) <= 1400)
    recovered += page.records[0]?.text ?? ''
    if (page.nextOffset !== 4) break
    assert(page.nextTextOffset > textOffset)
    textOffset = page.nextTextOffset
  }
  assert.equal(recovered, report)
  assert.equal((await tool({ sessionId: staleSession }) as { error: { code: string } }).error.code, 'transcript_changed')
  assert.equal((await tool({ slot: 2 }) as { error: { code: string } }).error.code, 'not_started')
  assert.equal(identity(), before)
  assert(mock.ptyRequests.length > 0 && mock.ptyRequests.every(request => request.backendType === 'buffered'))
  assert(mock.commands.every(command => !/attach-session|send-keys|resize|\bssh\b/.test(command)))
  assert(mock.messages.every(frame => frame.data && /^[A-Za-z0-9+/=]+\n$/.test(frame.data)))

  rmSync(file)
  symlinkSync(join(projectDir, `${staleSession}.jsonl`), file)
  assert.equal((await tool() as { error: { code: string } }).error.code, 'transcript_unavailable')
})
