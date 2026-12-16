import { randomUUID } from 'node:crypto'
import type { Target } from '../shared/contracts.ts'
import type { Login } from './auth.ts'
import { runProbe } from './coder-pty.ts'
import { AppError, integer, record, uuid } from './errors.ts'
import { quote, sessionName, type TerminalConfig } from './session-discovery.ts'
import { transcriptReader } from './transcript-reader.ts'

export const TRANSCRIPT_MAX_BYTES = 32 * 1024
export interface TranscriptOptions {
  limit: number
  maxBytes: number
  offset?: number
  textOffset: number
  sessionId?: string
}

export function transcriptOptions(args: Record<string, unknown>): TranscriptOptions {
  const offset = args.offset === undefined ? undefined : integer(args.offset, 0, 100_000_000)
  const textOffset = integer(args.textOffset ?? 0, 0, 8 * 1024 * 1024)
  if (textOffset && offset === undefined) throw new AppError('transcript_offset', '继续读取同一条记录时须同时提供 offset 和 textOffset。')
  return {
    limit: integer(args.limit ?? 40, 1, 100),
    maxBytes: integer(args.maxBytes ?? 16 * 1024, 1024, TRANSCRIPT_MAX_BYTES),
    offset, textOffset,
    sessionId: args.sessionId === undefined ? undefined : uuid(args.sessionId),
  }
}

const errors = new Map<string, [string, number]>([
  ['not_started', ['指定的 cc 槽位当前没有可读取的 tmux 会话。', 409]],
  ['transcript_session_missing', ['当前窗格没有与存活进程匹配的 Claude Code 会话记录。', 404]],
  ['transcript_ambiguous', ['当前窗格有多条同样新的 Claude Code 会话记录，无法安全选择。', 409]],
  ['transcript_missing', ['远端未找到当前会话的 Claude Code 记录或 transcript。', 404]],
  ['transcript_unavailable', ['无法安全读取远端 Claude Code 会话记录或 transcript。', 409]],
  ['transcript_size', ['当前 transcript 或会话目录超过读取上限。', 413]],
  ['transcript_changed', ['读取期间槽位或 transcript 已更换；请省略分页参数重新读取。', 409]],
  ['transcript_offset', ['记录内偏移超出文本范围；请使用工具返回的分页参数。', 400]],
  ['transcript_dependency', ['远端 Linux Agent 缺少 python3，无法读取 transcript。', 409]],
])

export function transcriptCommand(config: TerminalConfig, slot: Target['slot'], nonce: string, options: TranscriptOptions) {
  const ready = `DSH_TRANSCRIPT_READY_${nonce}`
  const end = `DSH_TRANSCRIPT_END_${nonce}`
  // 通过独立 PTY 分行发送固定读取程序，避免把程序塞进 WebSocket URL 或 Agent 初始化帧。
  const lines = Buffer.from(transcriptReader).toString('base64').match(/.{1,768}/g)!
  const loader = `import base64,sys;print(${JSON.stringify(ready)});exec(base64.b64decode(b''.join(sys.stdin.buffer.readline() for _ in range(${lines.length}))))`
  const args = [nonce, config.tmuxSocket ?? '', sessionName(config, slot), String(options.offset ?? ''),
    String(options.textOffset), String(options.limit), String(options.maxBytes), options.sessionId ?? '']
  const missing = Buffer.from(JSON.stringify({ error: 'transcript_dependency' })).toString('base64')
  const body = `command -v python3 >/dev/null 2>&1 || { printf '\\n%s\\n%s\\n%s\\n' ${quote(`DSH_TRANSCRIPT_${nonce}`)} ${quote(missing)} ${quote(end)}; exit 1; }; stty -echo 2>/dev/null || :; exec python3 -I -u -c ${quote(loader)} ${args.map(quote).join(' ')}`
  return { command: `sh -c ${quote(body)}`, end, input: { ready, lines } }
}

export function parseTranscript(output: string, nonce: string, options: TranscriptOptions) {
  const begin = `DSH_TRANSCRIPT_${nonce}\n`, end = `\nDSH_TRANSCRIPT_END_${nonce}`
  const normalized = output.replace(/\r/g, '')
  const start = normalized.indexOf(begin), finish = normalized.indexOf(end, start + begin.length)
  const malformed = () => new AppError('transcript_format', '远端 transcript 响应格式不正确。', 502)
  if (start < 0 || finish < 0) throw malformed()
  const body = normalized.slice(start + begin.length, finish)
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(body) || body.length % 4 || body.length > Math.ceil(options.maxBytes / 3) * 4) throw malformed()
  const bytes = Buffer.from(body, 'base64')
  if (bytes.length > options.maxBytes) throw malformed()
  let data: Record<string, unknown>
  try { data = record(JSON.parse(bytes.toString('utf8'))) } catch { throw malformed() }
  if (typeof data.error === 'string') {
    const error = errors.get(data.error)
    if (!error) throw malformed()
    throw new AppError(data.error, ...error)
  }
  try {
    const sessionId = uuid(data.sessionId)
    if (options.sessionId && options.sessionId !== sessionId) throw new AppError('transcript_changed', ...errors.get('transcript_changed')!)
    const totalCount = integer(data.totalCount, 0, 100_000_000)
    const offset = integer(data.offset, 0, totalCount)
    const textOffset = integer(data.textOffset, 0, 8 * 1024 * 1024)
    const nextOffset = data.nextOffset === null ? null : integer(data.nextOffset, offset, totalCount - 1)
    const nextTextOffset = integer(data.nextTextOffset, 0, 8 * 1024 * 1024)
    const skippedLines = integer(data.skippedLines, 0, 128 * 1024 * 1024)
    if (offset !== (options.offset === undefined ? Math.max(0, totalCount - options.limit) : Math.min(totalCount, options.offset))
        || textOffset !== options.textOffset || (nextTextOffset && nextOffset === null)
        || (nextOffset === offset && nextTextOffset <= textOffset)
        || typeof data.truncated !== 'boolean' || !Array.isArray(data.records) || data.records.length > options.limit) throw malformed()
    const records = data.records.map((item, index) => {
      const entry = record(item)
      if (entry.index !== offset + index || entry.index >= totalCount || !['user', 'assistant', 'system', 'attachment'].includes(String(entry.role))
          || typeof entry.role !== 'string' || typeof entry.text !== 'string' || typeof entry.toolResultTruncated !== 'boolean') throw malformed()
      return { index: entry.index, role: entry.role, text: entry.text, toolResultTruncated: entry.toolResultTruncated }
    })
    return { sessionId, totalCount, offset, textOffset, records, nextOffset, nextTextOffset, skippedLines, truncated: data.truncated }
  } catch (error) {
    if (error instanceof AppError && error.code === 'transcript_changed') throw error
    throw malformed()
  }
}

export async function readSessionTranscript(login: Login, target: Target, config: TerminalConfig, options: TranscriptOptions, signal: AbortSignal) {
  const nonce = randomUUID().replaceAll('-', '')
  const { command, end, input } = transcriptCommand(config, target.slot, nonce, options)
  const output = await runProbe(login.api, target.agentId, command, end, signal, input)
  return parseTranscript(output, nonce, options)
}
