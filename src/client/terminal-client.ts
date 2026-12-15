import type { TerminalAction, TerminalFrame, TerminalHandle, TerminalSnapshot, SessionStopResult } from '../shared/contracts.ts'
import { api, ClientError, errorMessage } from './api.ts'
export function resolveTerminalTransport(value: unknown): 'snapshot' | 'sse' {
  // 旧后端不提供此字段，空值沿用原 in_process 终端流。
  if (value === undefined || value === null || value === '' || value === 'sse') return 'sse'
  if (value === 'snapshot') return 'snapshot'
  throw new ClientError('终端传输模式未知，请重新打开。')
}
export interface TerminalCallbacks { frame(frame: TerminalFrame): Promise<void> | void; error(message: string): void; reset(): void; snapshot?(snapshot: TerminalSnapshot): Promise<void> | void }
// 先移除完整的控制字符串和序列，再移除剩余控制字符。仅 ANSI 字段可传入受限的 SGR。
const snapshotControls = /(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)|(?:\x1b[P^_X]|[\x90\x98\x9e\x9f])[\s\S]*?(?:\x1b\\|\x9c|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]?|\x1b[ -/]*[0-~]?|[\x00-\x09\x0b-\x1f\x7f-\x9f]/g
const colorByte = '(?:[0-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-5])'
const sgrParameter = `(?:[0-4]|[7-9]|[34][0-7]|9[0-7]|10[0-7]|(?:38|48);(?:5;${colorByte}|2;${colorByte};${colorByte};${colorByte}))`
const snapshotSgr = new RegExp(`^\\x1b\\[${sgrParameter}(?:;${sgrParameter})*m$`)
export function snapshotDisplay(snapshot: TerminalSnapshot, cols: number, rows: number): string {
  const ansiText = typeof snapshot.ansiText === 'string' && snapshot.ansiText.length <= 64 * 1024 ? snapshot.ansiText : undefined
  const lines = (ansiText ?? snapshot.text).replace(snapshotControls, control => ansiText !== undefined && snapshotSgr.test(control) ? control : '').split('\n').slice(0, Math.min(rows, snapshot.rows))
  const text = lines.map((line, index) => `\x1b[${index + 1};1H${line}\x1b[0m`).join('')
  const x = Math.max(0, Math.min(cols - 1, snapshot.cols - 1, snapshot.cursorX))
  const y = Math.max(0, Math.min(rows - 1, snapshot.rows - 1, snapshot.cursorY))
  return `\x1b[0m\x1b[H\x1b[2J\x1b[?7l${text}\x1b[?7h\x1b[${y + 1};${x + 1}H`
}
export class TerminalClient {
  private seq = 0
  private stopped = false
  private brokenInput = false
  private queue: Promise<unknown> = Promise.resolve()
  private stopRequest?: Promise<SessionStopResult>
  private queuedBytes = 0
  private abort = new AbortController()
  private snapshotRevision = 0
  invalidateSnapshot(): void { ++this.snapshotRevision }
  constructor(readonly handle: TerminalHandle, private callbacks: TerminalCallbacks, private transport: 'snapshot' | 'sse') {}
  async read(): Promise<void> {
    if (this.transport === 'snapshot') return this.readSnapshots()
    if (this.transport !== 'sse') { this.callbacks.error('终端传输模式未知，请重新打开。'); return }
    let retries = 0
    while (!this.stopped && retries <= 6) {
      try {
        const response = await api.stream(this.handle.id, this.abort.signal)
        if (!response.ok || !response.body) throw new Error('终端输出连接失败。')
        this.callbacks.reset()
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let buffer = ''
        try {
          while (!this.stopped) {
            const chunk = await reader.read(); if (chunk.done) break
            buffer += decoder.decode(chunk.value, { stream: true })
            if (buffer.length > 2 * 1024 * 1024) throw new Error('终端输出帧超出大小限制。')
            let boundary: number
            while ((boundary = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 1)
              if (line) { const frame = JSON.parse(line) as TerminalFrame; await this.callbacks.frame(frame); if (frame.type === 'end') { this.stopped = true; break } }
            }
          }
        } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
        if (!this.stopped) throw new Error('终端输出已断开。')
      } catch (error) {
        if (this.stopped) return
        this.callbacks.error(`${errorMessage(error)} 正在恢复查看；未确认输入不会重发。`)
        ++retries
        await new Promise<void>(resolve => { const timer = setTimeout(done, Math.min(10_000, 500 * 2 ** retries)); const signal = this.abort.signal; function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }; signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done() })
      }
    }
    if (!this.stopped) this.callbacks.error('多次重连失败。请关闭后重新打开终端；远端会话不会因此被终止。')
  }
  private async readSnapshots(): Promise<void> {
    let cursor: string | undefined; let renderedRevision = -1
    while (!this.stopped) {
      try {
        const snapshot = await api.terminalState(this.handle.id, this.abort.signal)
        if (this.stopped) return
        if (snapshot.cursor !== cursor || renderedRevision !== this.snapshotRevision) {
          if (!this.callbacks.snapshot) throw new Error('终端快照显示不可用。')
          const revision = this.snapshotRevision
          await this.callbacks.snapshot(snapshot)
          if (this.stopped) return
          cursor = snapshot.cursor; renderedRevision = revision
        }
        await this.callbacks.frame({ type: 'state', connected: !snapshot.ended && snapshot.connected, writable: !snapshot.ended && snapshot.writable, message: snapshot.message })
        if (this.stopped) return
        if (snapshot.ended) {
          this.stopped = true
          await this.callbacks.frame({ type: 'end', message: snapshot.message ?? '终端会话已结束。' })
          return
        }
      } catch (error) {
        if (this.stopped) return
        if (error instanceof ClientError && ['terminal_gone', 'login_required', 'stale_login', 'host_auth', 'wrong_view', 'terminals_disabled'].includes(error.code)) {
          this.stopped = true
          await this.callbacks.frame({ type: 'end', message: `${errorMessage(error)} 请关闭后重新打开终端；未确认输入不会重发。` })
          return
        }
        this.callbacks.error(`${errorMessage(error)} 正在恢复查看；未确认输入不会重发。`)
      }
      await new Promise<void>(resolve => {
        const signal = this.abort.signal; const timer = setTimeout(done, 1500)
        function done() { clearTimeout(timer); signal.removeEventListener('abort', done); resolve() }
        signal.addEventListener('abort', done, { once: true }); if (signal.aborted) done()
      })
    }
  }
  action(action: Omit<TerminalAction, 'id' | 'seq'>): void {
    if (this.stopped || this.brokenInput || this.stopRequest) return
    const bytes = action.data ? new TextEncoder().encode(action.data).length : 0
    if (bytes > 16 * 1024 || this.queuedBytes + bytes > 64 * 1024) { this.callbacks.error('粘贴/输入过大，已拒绝发送（单次上限 16 KiB）。请分段输入。'); return }
    this.queuedBytes += bytes
    this.queue = this.queue.then(async () => {
      this.queuedBytes -= bytes
      if (this.stopped || this.brokenInput || this.stopRequest) return
      try { await api.action({ ...action, id: this.handle.id, seq: ++this.seq }) }
      catch (error) { this.brokenInput = true; this.callbacks.error(`${errorMessage(error)} 为避免重复确认，输入已锁定；请关闭后重新附着。`) }
    })
  }
  stop(mode: 'graceful' | 'force'): Promise<SessionStopResult> {
    // 等待已发出的输入完成，丢弃尚未发送的队列；一次操作只发送一次停止请求。
    this.stopRequest ??= this.queue.then(() => api.stop(this.handle.id, mode, this.handle.target))
    return this.stopRequest
  }
  close(): void { if (this.stopped && this.abort.signal.aborted) return; this.stopped = true; this.abort.abort(); void api.close(this.handle.id).catch(() => {}) }
}
