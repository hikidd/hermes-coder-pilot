import { randomUUID } from 'node:crypto'
import { SLOTS, type SessionPreview } from '../shared/contracts.ts'
import type { Login } from './auth.ts'
import { runProbe } from './coder-pty.ts'
import { AppError } from './errors.ts'
import { quote, tmux, type TerminalConfig } from './session-discovery.ts'

/** A bounded screen capture, never an attachment, input, resize or task-state probe. */
export function previewCommand(config: TerminalConfig, nonce: string): string {
  const body = `t(){ ${tmux(config)} "$@"; }; b(){ base64 | tr -d '\\r\\n'; }; printf '\\nDSH_PREVIEW_${nonce}\\n'; for n in 1 2 3 4 5; do s=${quote(config.sessionPrefix)}$n; t has-session -t "=$s" 2>/dev/null || continue; printf '%s|' "$n"; t display-message -p -t "=$s:" '#{pane_current_path}' 2>/dev/null | head -c 1024 | b; printf '|'; t display-message -p -t "=$s:" '#{window_activity}' 2>/dev/null | tr -d '\\r\\n'; printf '|'; v=$(t capture-pane -p -t "=$s:" -S -24 2>/dev/null); r=$?; printf '%s' "$v" | tail -c 3072 | b; printf '|%s\\n' "$r"; done; printf 'DSH_PREVIEW_END_${nonce}\\n'`
  return `sh -c ${quote(body)}`
}
export function parsePreviews(output: string, nonce: string): SessionPreview[] {
  const begin = `DSH_PREVIEW_${nonce}`, end = `DSH_PREVIEW_END_${nonce}`
  const start = output.indexOf(begin), finish = output.indexOf(end, start + begin.length)
  if (start < 0 || finish < 0) throw new AppError('preview_format', '终端快照不完整。', 502)
  const rows = output.slice(start + begin.length, finish).replace(/\r/g, '').trim()
  if (!rows) return []
  const seen = new Set<number>()
  const decode = (value: string, limit: number) => {
    if (!/^[\w+/=]*$/.test(value) || value.length > limit * 2) throw new AppError('preview_format', '终端快照编码不正确。', 502)
    return Buffer.from(value, 'base64').toString('utf8').replace(/^�+/, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').trim()
  }
  return rows.split('\n').map(line => {
    const fields = line.split('|'), slot = Number(fields[0])
    if (fields.length !== 5 || !SLOTS.includes(slot as 1) || seen.has(slot) || !/^\d*$/.test(fields[2]!) || !/^\d+$/.test(fields[4]!)) throw new AppError('preview_format', '终端快照格式不正确。', 502)
    seen.add(slot)
    const seconds = Number(fields[2])
    return { slot: slot as SessionPreview['slot'], directory: decode(fields[1]!, 1024), text: decode(fields[3]!, 3072), ...(seconds > 0 && Number.isSafeInteger(seconds) && seconds < 10_000_000_000 ? { activityAt: seconds * 1000 } : {}), ...(fields[4] !== '0' ? { error: '暂时无法截取终端输出。' } : {}) }
  })
}
export class SessionPreviews {
  private cache = new Map<string, { until: number; value: Promise<SessionPreview[]> }>()
  private active = 0
  constructor(private config: TerminalConfig) {}
  clear(): void { this.cache.clear() }
  list(login: Login, agentId: string, fresh = false, config = this.config): Promise<SessionPreview[]> {
    const key = `${login.generation}:${agentId}:${config.tmuxSocket ?? ''}`, cached = this.cache.get(key)
    if (cached && (!fresh || cached.until === Infinity) && cached.until > Date.now()) return cached.value
    if (this.active >= 4) return Promise.reject(new AppError('preview_limit', '正在读取其他终端快照，请稍后重试。', 429))
    ++this.active
    const nonce = randomUUID().replaceAll('-', '')
    const value = runProbe(login.api, agentId, previewCommand(config, nonce), `DSH_PREVIEW_END_${nonce}`, login.signal).then(output => parsePreviews(output, nonce)).finally(() => { --this.active })
    const entry = { until: Infinity, value }; this.cache.set(key, entry)
    void value.then(() => { entry.until = Date.now() + 5000 }, () => { if (this.cache.get(key) === entry) this.cache.delete(key) })
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!)
    return value
  }
}
