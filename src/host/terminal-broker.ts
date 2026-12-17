import { randomUUID } from 'node:crypto'
import type { ControlState, Slot, Target, TerminalAction, TerminalFrame, TerminalHandle, TerminalSnapshot } from '../shared/contracts.ts'
import { SLOTS } from '../shared/contracts.ts'
import { Auth, type Login } from './auth.ts'
import { AppError, integer, uuid } from './errors.ts'
import { CoderPty, runProbe } from './coder-pty.ts'
import { attachCommand, detachCommand, SessionDiscovery, type TerminalConfig } from './session-discovery.ts'
import { TerminalOutput, type OutputView } from './terminal-output.ts'
import { keyStroke, type KeyStroke, type TaskInputMode } from './terminal-input.ts'
import { SessionPreviews } from './session-preview.ts'
import { readSessionTranscript, type TranscriptOptions } from './session-transcript.ts'
import { attachmentSocketCommand, parseAttachmentSocket, SessionSockets } from './session-sockets.ts'
import { setTimeout as delay } from 'node:timers/promises'
import { killSessionCommand, parseKillSession, parseStopProbe, sameSession, stopMode, stopProbeCommand, type StopMode, type StopObservation } from './session-stop.ts'
interface Attachment {
  key: string; login: Login; target: Target; config: TerminalConfig; reconnect: string; nonce: string; command: string
  pty?: CoderPty; opening?: Promise<void>; closed: boolean; connected: boolean; pid?: number; ended?: string; connectedAt?: number
  prefix: Buffer; prefixDone: boolean; history: Buffer[]; historyBytes: number; views: Set<string>
  launcherSocketUnverified?: boolean; retries: number; retry?: ReturnType<typeof setTimeout>
  output: TerminalOutput; controller: AbortController
}
interface View {
  id: string; attachment: Attachment; owner?: string; writable: boolean; seq: number; busy: boolean; lastResult?: { seq: number; writable: boolean }
  sink?: (frame: TerminalFrame) => void; cancelStream?: () => void; expiry?: ReturnType<typeof setTimeout>
}
const MAX_HISTORY = 128 * 1024
export class TerminalBroker {
  private attachments = new Map<string, Attachment>()
  private views = new Map<string, View>()
  private stopping = new Set<string>()
  private disposed = false
  readonly discovery: SessionDiscovery
  private previews: SessionPreviews
  private sockets: SessionSockets
  private transcriptReads = 0
  async readTranscript(target: Target, options: TranscriptOptions, signal: AbortSignal) {
    this.enabled()
    if (this.transcriptReads >= 4) throw new AppError('probe_limit', '正在读取其他会话记录，请稍后重试。', 429)
    const login = this.auth.require()
    const combined = AbortSignal.any([login.signal, signal])
    ++this.transcriptReads
    try {
      const { agent } = await login.api.target(target.workspaceId, target.agentId, combined)
      this.auth.assert(login)
      if (agent.os !== 'linux') throw new AppError('unsupported_agent', '会话记录仅支持 Linux Agent。', 409)
      const config = await this.sockets.resolve(login, target.agentId, true)
      this.auth.assert(login)
      const page = await readSessionTranscript(login, target, config, options, combined)
      this.auth.assert(login)
      if (combined.aborted) throw new AppError('cancelled', '读取已取消。', 409)
      return { target, ...page }
    } finally {
      --this.transcriptReads
    }
  }
  async sessionPreviews(workspaceId: string, agentId: string, fresh = false, signal?: AbortSignal) {
    this.enabled(); const login = this.auth.require(); uuid(workspaceId); uuid(agentId)
    const { agent } = await login.api.target(workspaceId, agentId, signal ? AbortSignal.any([login.signal, signal]) : login.signal); this.auth.assert(login)
    if (agent.os !== 'linux') throw new AppError('unsupported_agent', '终端快照仅支持 Linux tmux。', 409)
    if (signal?.aborted) throw new AppError('cancelled', '读取已取消。', 409)
    const config = await this.sockets.resolve(login, agentId); this.auth.assert(login)
    const previews = await this.previews.list(login, agentId, fresh, config); this.auth.assert(login)
    if (signal?.aborted) throw new AppError('cancelled', '读取已取消。', 409)
    return previews
  }
  constructor(private auth: Auth, private config: TerminalConfig) {
    this.discovery = new SessionDiscovery(config)
    this.previews = new SessionPreviews(config)
    this.sockets = new SessionSockets(config)
    auth.onReset(() => { this.sockets.clear(); this.previews.clear(); this.clear() })
  }
  private enabled(): void { if (!this.config.terminals || this.disposed) throw new AppError('terminals_disabled', '此安装未启用交互终端。', 403) }
  async sessions(workspaceId: string, agentId: string, fresh = false, signal?: AbortSignal) {
    this.enabled(); const login = this.auth.require(); uuid(workspaceId); uuid(agentId)
    if (signal?.aborted) throw new AppError('cancelled', '读取已取消。', 409)
    await login.api.target(workspaceId, agentId, signal ? AbortSignal.any([login.signal, signal]) : login.signal); this.auth.assert(login)
    const config = await this.sockets.resolve(login, agentId, fresh); this.auth.assert(login)
    const sessions = await this.discovery.list(login, agentId, fresh, config); this.auth.assert(login)
    if (signal?.aborted) throw new AppError('cancelled', '读取已取消。', 409)
    return sessions
  }
  control(): ControlState { return { hermesAllowed: true } }
  assertWritableTarget(id: string, target: Target): void {
    const view = this.view(id), current = view.attachment.target
    if (view.owner || !view.writable) throw new AppError('readonly', '只读终端不能结束会话。', 403)
    if (current.workspaceId !== target.workspaceId || current.agentId !== target.agentId || current.slot !== target.slot) throw new AppError('wrong_target', '结束目标与当前终端不一致。', 403)
  }
  private available(key: string): void {
    if (this.stopping.has(key)) throw new AppError('stop_in_progress', '该会话正在结束，请等待结果后再操作。', 409)
  }
  async stop(owner: string, target: Target, mode: StopMode, cursor: string | undefined, waitMs: number, signal: AbortSignal, onAttempt: () => void): Promise<StopObservation> {
    this.enabled(); uuid(target.workspaceId); uuid(target.agentId); stopMode(mode); integer(waitMs, 0, 10_000)
    if (!SLOTS.includes(target.slot)) throw new AppError('invalid_slot', '只允许 cc1～cc9。')
    const login = this.auth.require()
    const combined = AbortSignal.any([login.signal, signal])
    const { agent } = await login.api.target(target.workspaceId, target.agentId, combined); this.auth.assert(login)
    if (agent.os !== 'linux') throw new AppError('unsupported_agent', '结束会话仅支持 Linux tmux。', 409)
    const key = `${login.generation}:${target.workspaceId}:${target.agentId}:${target.slot}`
    this.available(key); this.stopping.add(key)
    try {
      const attachment = this.attachments.get(key)
      if (attachment) {
        clearTimeout(attachment.retry); attachment.retry = undefined
        // 退出后的连接恢复只能附着，不能再次调用最初的启动器。
        attachment.command = attachCommand(attachment.config, target.slot, attachment.nonce, false)
        attachment.reconnect = randomUUID()
        await attachment.opening
      }
      if (attachment?.launcherSocketUnverified) {
        if (!attachment.pid || !attachment.pty?.connected) throw new AppError('tmux_unavailable', '无法确认启动器实际连接的会话；请重新查询。', 409)
        const nonce = randomUUID().replaceAll('-', '')
        const output = await runProbe(login.api, target.agentId, attachmentSocketCommand(attachment.config, target.slot, attachment.pid, nonce), `DSH_ATTACHED_END_${nonce}`, combined)
        this.auth.assert(login)
        attachment.config = { ...attachment.config, tmuxSocket: parseAttachmentSocket(output, nonce) }
        attachment.command = attachCommand(attachment.config, target.slot, attachment.nonce, false)
        attachment.launcherSocketUnverified = false
        this.discovery.clear(); this.previews.clear(); this.sockets.clear()
      }
      const config = attachment?.config ?? await this.sockets.resolve(login, target.agentId, true)
      const probe = async (serverPid?: number) => {
        this.auth.assert(login)
        const nonce = randomUUID().replaceAll('-', '')
        const output = await runProbe(login.api, target.agentId, stopProbeCommand(config, target.slot, nonce, serverPid), `DSH_STOP_END_${nonce}`, combined)
        this.auth.assert(login)
        return parseStopProbe(output, nonce)
      }
      const original = await probe()
      if (!original) {
        this.forgetTarget(key)
        return { sessionState: 'stopped', message: '已确认指定 tmux socket 下该 cc 会话不存在，未发送退出或结束命令。' }
      }
      let attempted = false; let failure: unknown
      const attempt = () => { attempted = true; onAttempt() }
      try {
        if (mode === 'force') {
          if (combined.aborted) throw new AppError('cancelled', '结束会话前操作已取消。', 409)
          const nonce = randomUUID().replaceAll('-', '')
          attempt()
          const output = await runProbe(login.api, target.agentId, killSessionCommand(config, target.slot, original, nonce), `DSH_KILL_END_${nonce}`, combined)
          this.auth.assert(login); parseKillSession(output, nonce)
        } else {
          const view = attachment && [...attachment.views].map(id => this.views.get(id)).find(view => view?.owner === owner)
          if (!attachment || !view) throw new AppError('stale_output', '正常退出前请先读取该会话的最新屏幕和 inputCursor。', 409)
          const page = await attachment.output.read(undefined, 64 * 1024, 0, combined, 'viewport')
          this.modelView(view.id, owner)
          if (!attachment.output.acceptsTaskCursor(cursor)) throw new AppError('stale_output', '输入区域已变化，请读取最新屏幕后再正常退出。', 409)
          if (page.truncated || !page.inputReady) throw new AppError('input_not_ready', '正常退出需要空闲且为空的普通输入框；请先中断任务并重新读取，或在用户明确要求时使用 force。', 409)
          await this.writeModel(view, '/exit\r', combined, attempt, true)
        }
      } catch (error) {
        if (!attempted || combined.aborted) throw error
        // 发送回执丢失时仍可核对会话是否消失，但绝不再次发送。
        failure = error
      }
      const until = Date.now() + waitMs
      for (;;) {
        const current = await probe(original.serverPid)
        if (!current || !sameSession(original, current)) {
          this.forgetTarget(key)
          return current
            ? { sessionState: 'running', code: 'session_replaced', message: '原会话已消失，但同名槽位已有新会话；未继续结束新会话，请重新查询。' }
            : { sessionState: 'stopped', message: '已核对远端 tmux：指定 cc 会话已结束。' }
        }
        if (failure) throw failure
        if (Date.now() >= until) return { sessionState: 'running', code: 'session_still_running', message: '退出操作后该 cc 会话仍存在；未自动升级为强制结束。请重新查询，或在用户明确要求时使用 force。' }
        await delay(Math.min(250, Math.max(0, until - Date.now())), undefined, { signal: combined })
      }
    } finally {
      this.discovery.clear(); this.previews.clear(); this.sockets.clear()
      this.stopping.delete(key)
      const attachment = this.attachments.get(key)
      if (attachment && !attachment.closed && !attachment.ended && !attachment.pty?.connected) this.disconnected(attachment)
    }
  }
  private forgetTarget(key: string): void {
    const attachment = this.attachments.get(key)
    if (attachment) {
      this.end(attachment, '远端原 cc 会话已结束，请重新打开终端以连接新会话。')
      for (const id of [...attachment.views]) this.close(id, '远端原 cc 会话已结束。')
    }
    this.discovery.clear(); this.previews.clear(); this.sockets.clear()
  }
  async open(target: Target, readonly: boolean, start: boolean, cols: number, rows: number, owner?: string, signal?: AbortSignal): Promise<TerminalHandle> {
    this.enabled(); uuid(target.workspaceId); uuid(target.agentId)
    if (!SLOTS.includes(target.slot)) throw new AppError('invalid_slot', '只允许 cc1～cc9。')
    integer(cols, 2, 500); integer(rows, 2, 300)
    if (this.views.size >= 15) throw new AppError('terminal_limit', '已达到终端视图上限，请先关闭其他视图。', 429)
    const login = this.auth.require()
    const { agent } = await login.api.target(target.workspaceId, target.agentId, signal ? AbortSignal.any([login.signal, signal]) : login.signal); this.auth.assert(login)
    if (signal?.aborted) throw new AppError('cancelled', '操作已取消。', 409)
    if (agent.os && agent.os !== 'linux') throw new AppError('unsupported_agent', '目前终端只支持 Linux Agent 与 tmux。', 409)
    const key = `${login.generation}:${target.workspaceId}:${target.agentId}:${target.slot}`
    this.available(key)
    let attachment = this.attachments.get(key)
    if (!attachment) {
      const config = await this.sockets.resolve(login, target.agentId); this.auth.assert(login)
      const sessions = await this.discovery.list(login, target.agentId, false, config); this.auth.assert(login)
      if (signal?.aborted) throw new AppError('cancelled', '操作已取消。', 409)
      if (this.views.size >= 15) throw new AppError('terminal_limit', '已达到终端视图上限，请先关闭其他视图。', 429)
      // 其他入口可能已在探测期间打开；始终共享该槽位已建立的连接和 socket。
      this.available(key)
      attachment = this.attachments.get(key)
      if (!attachment) {
        if (!sessions.find(session => session.slot === target.slot)?.exists && !start) throw new AppError('not_started', '此槽位尚未启动；请明确使用“启动并打开”。', 409)
        if (start && !sessions.find(session => session.slot === target.slot)?.exists && (this.config.tmuxSocket !== undefined || this.config.sessionPrefix !== 'claude-')) throw new AppError('custom_launcher', '自定义 tmux socket 下仅支持附着已有会话；cc 启动器必须由管理员配置。', 409)
        if (this.attachments.size >= 5) throw new AppError('attachment_limit', '已达到 5 个远端终端连接上限。', 429)
        const nonce = randomUUID().replaceAll('-', '')
        attachment = { key, login, target, config, launcherSocketUnverified: start && !sessions.find(session => session.slot === target.slot)?.exists, reconnect: randomUUID(), nonce, command: attachCommand(config, target.slot, nonce, start), closed: false, connected: false, prefix: Buffer.alloc(0), prefixDone: false, history: [], historyBytes: 0, views: new Set(), retries: 0, output: new TerminalOutput(), controller: new AbortController() }
        this.attachments.set(key, attachment)
      }
    }
    if (this.views.size >= 15) throw new AppError('terminal_limit', '已达到终端视图上限，请先关闭其他视图。', 429)
    const id = randomUUID(); const view: View = { id, attachment, owner, writable: !owner && !readonly, seq: 0, busy: false }
    this.views.set(id, view); attachment.views.add(id)
    this.armExpiry(view)
    const cancelled = () => this.close(id)
    signal?.addEventListener('abort', cancelled, { once: true })
    try { await this.connect(attachment, cols, rows); this.auth.assert(login); this.available(key); if (signal?.aborted) throw new AppError('cancelled', '操作已取消。', 409) }
    catch (error) { const ended = attachment.ended; this.close(id); if (signal?.aborted) throw new AppError('cancelled', '操作已取消。', 409); if (ended) throw new AppError('terminal_start_failed', ended, 409); throw error }
    finally { signal?.removeEventListener('abort', cancelled) }
    this.broadcastState(attachment)
    return { id, writable: view.writable, target }
  }
  private connect(attachment: Attachment, cols = 100, rows = 30): Promise<void> {
    if (attachment.closed || attachment.ended) return Promise.resolve()
    if (attachment.opening) return attachment.opening
    if (attachment.pty?.connected) return Promise.resolve()
    if (attachment.retries > 0) {
      attachment.history = []; attachment.historyBytes = 0; attachment.output.reset()
      this.broadcast(attachment, { type: 'reset' })
    }
    attachment.output.resize(cols, rows)
    const attempt = CoderPty.open(attachment.login.api, { agentId: attachment.target.agentId, command: attachment.command, reconnect: attachment.reconnect, cols, rows, signal: AbortSignal.any([attachment.login.signal, attachment.controller.signal]) }, data => this.output(attachment, data), () => this.disconnected(attachment))
      .then(pty => {
        if (attachment.closed || attachment.ended) { pty.close(); return }
        attachment.pty = pty; attachment.connected = pty.connected; attachment.connectedAt = Date.now()
        this.broadcastState(attachment)
      }).finally(() => { attachment.opening = undefined })
    attachment.opening = attempt; return attempt
  }
  private output(attachment: Attachment, data: Buffer): void {
    if (attachment.closed || attachment.ended) return
    attachment.prefix = Buffer.concat([attachment.prefix, data])
    const pidMarker = `DSH_${attachment.nonce}:`, errorMarker = `DSH_ERROR_${attachment.nonce}:`
    const pidFrame = new RegExp(`\\x1e?${pidMarker}(\\d+)(?:\\x1f(?:\\r?\\n)?|\\r?\\n)`)
    let match: RegExpExecArray | null
    // The screen backend may remove RS/US; the newline terminator survives.
    while ((match = pidFrame.exec(attachment.prefix.toString('latin1')))) {
      const pid = Number(match[1])
      if (Number.isSafeInteger(pid) && pid > 1) attachment.pid = pid
      attachment.prefix = Buffer.concat([attachment.prefix.subarray(0, match.index), attachment.prefix.subarray(match.index + match[0].length)])
      attachment.prefixDone = true
    }
    const errorFrame = new RegExp(`${errorMarker}([^\\r\\n]*)\\r?\\n`).exec(attachment.prefix.toString('latin1'))
    if (errorFrame) {
      this.writeOutput(attachment, Buffer.concat([attachment.prefix.subarray(0, errorFrame.index), attachment.prefix.subarray(errorFrame.index + errorFrame[0].length)]))
      attachment.prefix = Buffer.alloc(0)
      const messages: Record<string, string> = {
        missing_tmux: '会话启动失败：工作区中找不到 tmux，请先配置工作区模板。',
        missing_launcher: `会话启动失败：找不到 cc${attachment.target.slot} 启动器，请检查工作区的启动器安装和 PATH。`,
        invalid_directory: '会话启动失败：无法进入配置的会话目录，请检查目录是否存在及访问权限。',
        launcher_failed: `会话启动失败：cc${attachment.target.slot} 启动器执行失败，请检查上方终端输出。`,
      }
      this.end(attachment, messages[errorFrame[1]!] ?? '会话启动失败，请检查工作区启动器。')
      return
    }
    if (!attachment.prefixDone && attachment.prefix.length <= 4096) return
    attachment.prefixDone = true
    // Keep incomplete protocol frames (including their split prefixes) out of output.
    let boundary = attachment.prefix.length
    for (const marker of [`\x1e${pidMarker}`, pidMarker, errorMarker]) {
      const bytes = Buffer.from(marker), index = attachment.prefix.indexOf(bytes)
      if (index >= 0) boundary = Math.min(boundary, index)
      for (let size = Math.min(bytes.length - 1, attachment.prefix.length); size > 0; --size) {
        if (attachment.prefix.subarray(attachment.prefix.length - size).equals(bytes.subarray(0, size))) { boundary = Math.min(boundary, attachment.prefix.length - size); break }
      }
    }
    this.writeOutput(attachment, attachment.prefix.subarray(0, boundary))
    attachment.prefix = attachment.prefix.subarray(boundary)
    if (attachment.prefix.length > 4096) { attachment.prefix = Buffer.alloc(0); this.end(attachment, '终端启动握手数据不完整，请关闭后重新打开。') }
  }
  private writeOutput(attachment: Attachment, data: Buffer): void {
    if (!data.length) return
    attachment.output.write(data)
    attachment.history.push(data); attachment.historyBytes += data.length
    while (attachment.historyBytes > MAX_HISTORY && attachment.history.length) attachment.historyBytes -= attachment.history.shift()!.length
    this.broadcast(attachment, { type: 'output', data: data.toString('base64') })
  }
  private end(attachment: Attachment, message: string): void {
    if (attachment.closed || attachment.ended) return
    attachment.ended = message; attachment.connected = false
    clearTimeout(attachment.retry); attachment.retry = undefined; attachment.controller.abort(); attachment.pty?.close(); attachment.pty = undefined
    this.broadcast(attachment, { type: 'end', message })
    for (const id of attachment.views) this.views.get(id)?.cancelStream?.()
  }
  private disconnected(attachment: Attachment): void {
    if (attachment.closed || attachment.ended) return
    if (attachment.connectedAt && Date.now() - attachment.connectedAt >= 30_000) attachment.retries = 0
    attachment.connectedAt = undefined; attachment.connected = false; attachment.pty = undefined
    if (this.stopping.has(attachment.key)) return
    if (attachment.retry) return
    if (attachment.retries >= 6) { this.end(attachment, '多次重连失败，已停止自动恢复。请关闭后重新打开终端；远端会话不会因此被终止。'); return }
    this.broadcastState(attachment, '连接断开，正在恢复；未确认的输入不会重放。')
    const delay = Math.min(15_000, 500 * 2 ** attachment.retries++)
    attachment.retry = setTimeout(() => {
      attachment.retry = undefined
      if (attachment.closed || attachment.ended) return
      void this.connect(attachment).catch(() => this.disconnected(attachment))
    }, delay)
  }
  private broadcast(attachment: Attachment, frame: TerminalFrame): void {
    for (const id of attachment.views) this.views.get(id)?.sink?.(frame)
  }
  private broadcastState(attachment: Attachment, message?: string): void {
    if (attachment.ended) { this.broadcast(attachment, { type: 'end', message: attachment.ended }); return }
    for (const id of attachment.views) {
      const view = this.views.get(id)
      view?.sink?.({ type: 'state', connected: attachment.connected, writable: view.writable, control: this.control(), message })
    }
  }
  private view(id: string): View {
    const view = this.views.get(uuid(id)); if (!view) throw new AppError('terminal_gone', '终端视图已关闭，请重新打开。', 410)
    this.auth.assert(view.attachment.login); return view
  }
  private armExpiry(view: View): void {
    clearTimeout(view.expiry)
    view.expiry = setTimeout(() => this.close(view.id), view.owner ? 5 * 60_000 : 30_000)
    view.expiry.unref()
  }
  async snapshot(id: string): Promise<TerminalSnapshot> {
    this.enabled(); this.auth.require()
    const view = this.view(id)
    if (view.owner) throw new AppError('wrong_view', '模型视图只能通过模型控制接口读取。', 403)
    this.armExpiry(view)
    await view.attachment.output.flush()
    this.auth.assert(view.attachment.login)
    if (this.view(id) !== view) throw new AppError('terminal_gone', '终端视图已关闭，请重新打开。', 410)
    this.armExpiry(view)
    const attachment = view.attachment
    return { ...attachment.output.viewportSnapshot(), connected: attachment.connected, writable: view.writable, ...(attachment.ended ? { ended: true, message: attachment.ended } : !attachment.connected ? { message: '连接断开，正在恢复；未确认的输入不会重放。' } : {}) }
  }
  stream(id: string, signal: AbortSignal): Response {
    const view = this.view(id); view.cancelStream?.(); clearTimeout(view.expiry)
    const encoder = new TextEncoder(); let cancelled = false; let heartbeat: ReturnType<typeof setInterval>
    let stop: () => void = () => {}
    const stream = new ReadableStream<Uint8Array>({
      start: controller => {
        stop = () => {
          if (cancelled) return; cancelled = true; clearInterval(heartbeat); signal.removeEventListener('abort', stop)
          view.sink = undefined; view.cancelStream = undefined; this.armExpiry(view)
          try { controller.close() } catch {}
        }
        view.cancelStream = stop
        const send = (frame: TerminalFrame) => {
          if (cancelled) return
          if ((controller.desiredSize ?? 0) <= -512 * 1024) { stop(); return }
          try { controller.enqueue(encoder.encode(JSON.stringify(frame) + '\n')) } catch { stop() }
        }
        view.sink = send
        send({ type: 'state', connected: view.attachment.connected, writable: view.writable, control: this.control(), ...(view.attachment.ended ? { message: view.attachment.ended } : {}) })
        for (const chunk of view.attachment.history) send({ type: 'output', data: chunk.toString('base64') })
        if (view.attachment.ended) { send({ type: 'end', message: view.attachment.ended }); stop(); return }
        heartbeat = setInterval(() => send({ type: 'heartbeat' }), 10_000)
        signal.addEventListener('abort', stop, { once: true })
        if (signal.aborted) stop()
      },
      cancel: () => stop(),
    }, { highWaterMark: 64 * 1024, size: chunk => chunk.byteLength })
    return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } })
  }
  async action(action: TerminalAction): Promise<{ seq: number; writable: boolean }> {
    const view = this.view(action.id); const attachment = view.attachment
    this.available(attachment.key)
    if (attachment.ended) throw new AppError('terminal_ended', attachment.ended, 409)
    integer(action.seq, 1, Number.MAX_SAFE_INTEGER)
    if (view.owner) throw new AppError('wrong_view', '模型视图只能通过模型控制接口写入。', 403)
    if (action.seq === view.seq && view.lastResult) return view.lastResult
    if (view.busy) throw new AppError('input_order', '同一终端视图的输入必须按顺序发送。', 409)
    if (action.seq !== view.seq + 1) throw new AppError('input_order', '输入序号已失步，请重新打开终端；不会重放输入。', 409)
    view.seq = action.seq; view.lastResult = undefined; view.busy = true
    try {
      if (!view.writable) throw new AppError('readonly', '当前视图为只读。', 403)
      if (action.action === 'input') {
        if (typeof action.data !== 'string' || Buffer.byteLength(action.data) > 16 * 1024) throw new AppError('input_size', '单次输入不能超过 16 KiB。', 413)
        const pty = attachment.pty
        if (!pty?.connected) throw new AppError('disconnected', '终端已断开；输入不会自动重放。', 409)
        attachment.output.invalidateInput()
        await pty.send({ data: action.data })
        if (!pty.connected) throw new AppError('disconnected', '连接已断开，输入结果未知；不会自动重发。', 409)
      } else if (action.action === 'resize') {
        if (!attachment.pty?.connected) throw new AppError('disconnected', '终端已断开，无法调整大小。', 409)
        const cols = integer(action.cols, 2, 500); const rows = integer(action.rows, 2, 300)
        await attachment.pty.send({ width: cols, height: rows }); attachment.output.resize(cols, rows)
      } else throw new AppError('invalid_action', '不支持的终端操作。')
      return view.lastResult = { seq: view.seq, writable: view.writable }
    } finally { view.busy = false }
  }
  private modelView(id: string, owner: string): View {
    const view = this.view(id)
    if (!owner || view.owner !== owner) throw new AppError('wrong_owner', '该控制句柄不属于当前 Hermes 对话。', 403)
    this.armExpiry(view); return view
  }
  async readModel(id: string, owner: string, cursor?: string, maxBytes?: number, waitMs?: number, signal?: AbortSignal, screenView: OutputView = 'history') {
    const view = this.modelView(id, owner); const attachment = view.attachment
    const page = await attachment.output.read(cursor, maxBytes, waitMs, signal, screenView)
    this.modelView(id, owner)
    return { ...page, connected: attachment.connected, control: this.control(), taskStatus: 'untracked' as const }
  }
  async sendModel(id: string, owner: string, data: string, cursor: string | undefined, signal: AbortSignal, onAttempt: () => void, inputMode: TaskInputMode = 'prompt'): Promise<void> {
    const view = this.modelView(id, owner); const attachment = view.attachment
    const page = await attachment.output.read(undefined, 64 * 1024, 0, signal, 'viewport')
    this.modelView(id, owner)
    if (data !== '\x03') {
      if (!attachment.output.acceptsTaskCursor(cursor)) throw new AppError('stale_output', '输入区域已变化，请读取最新屏幕和 inputCursor 后再提交任务。', 409)
      if (inputMode !== 'prompt' && inputMode !== 'paste') throw new AppError('invalid_input_mode', 'inputMode 仅支持 prompt 或 paste。')
      if (page.input.kind === 'menu' || page.input.kind === 'trust') throw new AppError('input_not_ready', '当前是交互菜单，请读取最新屏幕后使用 coder_send_keys 回答。', 409)
      if (page.truncated || inputMode === 'prompt' && !page.inputReady) throw new AppError('input_not_ready', '未确认普通输入框；查看 input 原因和活动视口，确认可接收补充消息时使用 inputMode: paste。', 409)
      if (inputMode === 'paste' && !page.input.bracketedPaste) throw new AppError('paste_not_ready', '终端未启用括号粘贴，不能使用补充消息路径。', 409)
      if (inputMode === 'paste' && page.input.promptEmpty === false) throw new AppError('input_not_ready', '输入行可能已有文字；请先读取屏幕处理现有输入。', 409)
    }
    await this.writeModel(view, data === '\x03' ? data : attachment.output.taskInput(data), signal, onAttempt)
  }
  async sendKeysModel(id: string, owner: string, stroke: KeyStroke, cursor: string | undefined, signal: AbortSignal, onAttempt: () => void): Promise<void> {
    const keys = keyStroke(stroke)
    const view = this.modelView(id, owner); const output = view.attachment.output
    const page = await output.read(undefined, 64 * 1024, 0, signal, 'viewport')
    this.modelView(id, owner)
    if (!cursor || cursor !== output.cursor) throw new AppError('stale_output', '按键操作需要最新屏幕的 nextCursor；请重新读取。', 409)
    if (page.truncated) throw new AppError('input_not_ready', '当前屏幕不完整，请重新建立完整屏幕后操作。', 409)
    if (page.input.kind === 'busy' || page.input.kind === 'unknown' && !page.input.bracketedPaste && !page.input.promptLine) throw new AppError('input_not_ready', '尚未观察到可操作的交互界面；普通任务请使用 coder_send_task。', 409)
    if (page.input.kind === 'trust' && keys.key !== 'escape') {
      if (keys.intent !== 'trust' || !keys.trustDirectory || !output.trustDirectoryMatches(keys.trustDirectory)) throw new AppError('trust_scope_required', '目录信任操作需要 intent: trust 和用户已授权、与屏幕路径行完全匹配的 trustDirectory。', 409)
    } else if (keys.intent === 'trust' && keys.key !== 'escape') throw new AppError('trust_prompt_required', '当前未识别到目录信任界面，不能提交信任操作。', 409)
    await this.writeModel(view, output.keyInput(keys.key, keys.text, keys.repeat), signal, onAttempt)
  }
  private async writeModel(view: View, input: string, signal: AbortSignal, onAttempt: () => void, exiting = false): Promise<void> {
    const attachment = view.attachment; const pty = attachment.pty
    if (!exiting) this.available(attachment.key)
    if (!pty?.connected) throw new AppError('disconnected', '终端未连接，未发送。', 409)
    if (signal.aborted) throw new AppError('cancelled', '发送前操作已取消。', 409)
    // 同步消耗观察令牌；其他入口仍可直接输入，但旧观察不能用于第二次写入。
    attachment.output.invalidateInput()
    onAttempt(); await pty.send({ data: input })
    this.auth.assert(attachment.login)
    if (!pty.connected || signal.aborted) throw new AppError('input_unknown', '投递结果未知；请读取终端，不会自动重发。', 409)
  }
  close(id: string, message = '终端视图已关闭；远端 tmux 会话保留。'): void {
    const view = this.views.get(id); if (!view) return
    clearTimeout(view.expiry); view.sink?.({ type: 'end', message }); view.cancelStream?.(); clearTimeout(view.expiry)
    this.views.delete(id); const attachment = view.attachment; attachment.views.delete(id)
    if (attachment.views.size === 0) this.release(attachment)
  }
  private release(attachment: Attachment): void {
    attachment.closed = true; clearTimeout(attachment.retry); attachment.controller.abort(); attachment.pty?.close(); this.attachments.delete(attachment.key)
    attachment.history = []; attachment.historyBytes = 0; attachment.output.dispose()
    // Detach ONLY this plugin's client, matched by PID and exact tmux session. Never kill a session or send terminal input.
    if (attachment.pid && !attachment.login.signal.aborted) {
      const nonce = randomUUID().replaceAll('-', '')
      void runProbe(attachment.login.api, attachment.target.agentId, detachCommand(attachment.config, attachment.target.slot, attachment.pid, nonce), `DSH_CLEAN_${nonce}`)
        .catch(() => { console.warn('[coder-pilot] Plugin PTY detach could not be confirmed; relying on Coder idle cleanup. No remote session is killed.') })
    } else if (attachment.connected) {
      console.warn('[coder-pilot] Plugin PTY closed without authenticated detach; relying on Coder idle cleanup. No remote session is killed.')
    }
  }
  clear(): void { for (const id of [...this.views.keys()]) this.close(id); this.discovery.clear(); this.previews.clear(); this.sockets.clear() }
  dispose(): void { this.clear(); this.disposed = true }
}
