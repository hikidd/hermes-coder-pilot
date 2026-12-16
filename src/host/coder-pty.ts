import WebSocket, { type RawData } from 'ws'
import { randomUUID } from 'node:crypto'
import { StringDecoder } from 'node:string_decoder'
import type { CoderApi } from './coder-api.ts'
import { apiUrl } from './coder-api.ts'
import { AppError, integer, uuid } from './errors.ts'
export interface PtyOptions { agentId: string; command: string; cols?: number; rows?: number; reconnect?: string; backendType?: 'buffered'; signal?: AbortSignal }
export function ptyUrl(api: CoderApi, options: PtyOptions): URL {
  const url = apiUrl(api.url, `api/v2/workspaceagents/${uuid(options.agentId)}/pty`)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.searchParams.set('reconnect', uuid(options.reconnect ?? randomUUID()))
  url.searchParams.set('command', options.command)
  if (options.backendType) url.searchParams.set('backend_type', options.backendType)
  url.searchParams.set('width', String(integer(options.cols ?? 100, 2, 500)))
  url.searchParams.set('height', String(integer(options.rows ?? 30, 2, 300)))
  return url
}
export class CoderPty {
  private socket: WebSocket
  private disposed = false
  private readonly abort: () => void
  private constructor(api: CoderApi, options: PtyOptions, readonly onData: (data: Buffer) => void, readonly onClose: (code: number) => void) {
    this.socket = new WebSocket(ptyUrl(api, options), { headers: { 'Coder-Session-Token': api.token }, followRedirects: false, handshakeTimeout: 15_000, maxPayload: 1024 * 1024, perMessageDeflate: false })
    this.socket.on('message', (data: RawData) => {
      if (!this.disposed) onData(Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data))
    })
    this.socket.on('error', () => {}) // Connection errors are reported without exposing raw details.
    this.socket.on('close', code => { if (!this.disposed) onClose(code) })
    this.abort = () => this.close()
    options.signal?.addEventListener('abort', this.abort, { once: true })
    this.socket.once('close', () => options.signal?.removeEventListener('abort', this.abort))
  }
  static async open(api: CoderApi, options: PtyOptions, onData: (data: Buffer) => void, onClose: (code: number) => void = () => {}): Promise<CoderPty> {
    if (options.signal?.aborted) throw new AppError('cancelled', '连接已取消。', 409)
    const pty = new CoderPty(api, options, onData, onClose)
    await new Promise<void>((resolve, reject) => {
      const fail = () => { pty.close(); reject(new AppError('pty_connect', 'Coder 终端连接失败：请检查权限、Agent、TLS 和部署的终端策略。', 502)) }
      const opened = () => { cleanup(); resolve() }
      const cleanup = () => { pty.socket.off('error', failed); pty.socket.off('close', failed); options.signal?.removeEventListener('abort', failed) }
      const failed = () => { cleanup(); fail() }
      pty.socket.once('open', opened); pty.socket.once('error', failed); pty.socket.once('close', failed)
      options.signal?.addEventListener('abort', failed, { once: true })
    })
    return pty
  }
  get connected(): boolean { return !this.disposed && this.socket.readyState === WebSocket.OPEN }
  async send(frame: { data: string } | { width: number; height: number }): Promise<void> {
    if (!this.connected) throw new AppError('disconnected', '终端已断开；输入不会自动重放。', 409)
    if (this.socket.bufferedAmount > 64 * 1024) throw new AppError('input_backpressure', '输入通道繁忙，请稍后手动重试。', 429)
    await new Promise<void>((resolve, reject) => this.socket.send(Buffer.from(JSON.stringify(frame)), error => error ? reject(new AppError('input_unknown', '输入结果未知；不会自动重发，请查看终端后再操作。', 409)) : resolve()))
  }
  close(): void { if (this.disposed) return; this.disposed = true; this.socket.terminate() }
}
// Short control-plane commands need a raw stream, not screen's rendered terminal.
// Coder >=2.21 supports backend_type; older/custom deployments may ignore it.
// Interactive attachments intentionally retain the deployment's default backend.
export async function runProbe(api: CoderApi, agentId: string, command: string, end: string, signal?: AbortSignal, input?: { ready: string; lines: readonly string[] }): Promise<string> {
  let pty: CoderPty | undefined; let output = ''; let bytes = 0; let settled = false; let sent = false
  const decoder = new StringDecoder('utf8')
  const controller = new AbortController()
  return new Promise<string>((resolve, reject) => {
    const progress = () => bytes === 0 ? '未收到输出' : `已接收 ${bytes} 字节，但未收到完整结束标记`
    const cancelled = () => finish(new AppError('cancelled', '会话元数据读取已取消。', 409))
    const finish = (error?: AppError) => {
      if (settled) return
      settled = true; clearTimeout(timer); signal?.removeEventListener('abort', cancelled)
      controller.abort(); pty?.close()
      error ? reject(error) : resolve(output)
    }
    const timer = setTimeout(() => finish(new AppError('probe_timeout', `会话元数据读取超时（${progress()}）。`, 504)), 12_000)
    const sendInput = async () => {
      const connection = pty
      if (!input || !connection || settled || sent || !output.includes(input.ready)) return
      sent = true
      try {
        for (const line of input.lines) {
          if (settled) return
          await connection.send({ data: line + '\n' })
        }
      } catch {
        finish(new AppError('probe_failed', '远端读取程序未能接收输入。', 502))
      }
    }
    signal?.addEventListener('abort', cancelled, { once: true })
    if (signal?.aborted) { cancelled(); return }
    const reconnect = randomUUID()
    void CoderPty.open(api, { agentId, command, reconnect, backendType: 'buffered', signal: AbortSignal.any([...(signal ? [signal] : []), controller.signal]) }, data => {
      bytes += data.byteLength
      if (bytes > 64 * 1024) return finish(new AppError('probe_size', '会话元数据超出大小限制。', 502))
      output += decoder.write(data)
      if (output.includes(end)) finish()
      else void sendInput()
    }, code => finish(new AppError('probe_closed', `读取会话元数据时连接断开（${progress()}；WebSocket ${code}）。`, 502)))
      .then(value => { pty = value; if (settled) pty.close(); else void sendInput() })
      .catch(error => finish(error instanceof AppError ? error : new AppError('probe_failed', '会话元数据读取失败。', 502)))
  })
}
