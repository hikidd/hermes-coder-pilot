import { Auth } from './auth.ts'
import { TerminalBroker } from './terminal-broker.ts'
import { AppError, integer, publicError, uuid } from './errors.ts'
import { keyStroke, taskInputMode, type KeyStroke, type TaskInputMode } from './terminal-input.ts'
import type { OutputView } from './terminal-output.ts'
import type { Target, TerminalHandle, Slot } from '../shared/contracts.ts'
import { stopMode, type StopObservation } from './session-stop.ts'
import type { TranscriptOptions } from './session-transcript.ts'

export interface Delivery {
  requestId: string; target: Target; delivery: 'not_sent' | 'sent' | 'unknown'
  code?: string; message: string; taskStatus: 'untracked'; sessionState?: 'stopped' | 'running' | 'unknown'
}
interface Lease { handle: Promise<TerminalHandle>; until: number; target: Target }
interface RequestRecord { fingerprint: string; result: Promise<Delivery>; until: number; settled: boolean }
export function targetOf(args: { workspaceId: unknown; agentId: unknown; slot: unknown }): Target {
  return { workspaceId: uuid(args.workspaceId), agentId: uuid(args.agentId), slot: integer(args.slot, 1, 9) as Slot }
}
export class SessionControl {
  private leases = new Map<string, Lease>()
  private requests = new Map<string, RequestRecord>()
  private disposed = false
  private unregister: () => void
  constructor(private auth: Auth, private broker: TerminalBroker) { this.unregister = auth.onReset(() => this.clear()) }
  private async login(signal: AbortSignal) {
    await this.auth.ready
    if (this.disposed) throw new AppError('control_closed', '会话控制服务已关闭。', 410)
    if (signal.aborted) throw new AppError('cancelled', '操作已取消。', 409)
    return this.auth.require()
  }
  async withVerifiedLogin<T>(run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    const login = await this.login(signal)
    const toolSignal = AbortSignal.any([login.signal, signal])
    // 文件传输和复用的终端连接可能不再请求 Coder API，先验证当前凭据。
    await login.api.user(toolSignal)
    this.auth.assert(login)
    return run(toolSignal)
  }
  async workspaces(search: string, offset: number, signal: AbortSignal, scope: 'mine' | 'all' = 'mine') {
    const login = await this.login(signal)
    const page = await login.api.workspaces(scope, search, integer(offset, 0, 100_000), AbortSignal.any([login.signal, signal]), login.user.id)
    this.auth.assert(login)
    return { ...page, workspaces: page.workspaces.map(workspace => ({ id: workspace.id, name: workspace.name, owner: workspace.owner, status: workspace.status, agents: workspace.agents.map(agent => ({ id: agent.id, name: agent.name, status: agent.status, os: agent.os })) })) }
  }
  async sessions(workspaceId: string, agentId: string, signal: AbortSignal) {
    await this.login(signal)
    const sessions = await this.broker.sessions(uuid(workspaceId), uuid(agentId), true, signal)
    return { sessions: sessions.map(session => ({ ...session, control: this.broker.control() })), taskStatus: 'untracked' }
  }
  private async lease(owner: string, target: Target, signal: AbortSignal, start = false): Promise<TerminalHandle> {
    const login = await this.login(signal)
    if (!owner || owner.length > 300) throw new AppError('owner_required', '必须从实际 Hermes 对话调用此工具。', 403)
    for (const [key, lease] of this.leases) if (lease.until < Date.now()) { this.leases.delete(key); void lease.handle.then(handle => this.broker.close(handle.id), () => {}) }
    const key = `${login.generation}:${owner}:${target.workspaceId}:${target.agentId}:${target.slot}`
    let lease = this.leases.get(key)
    if (!lease) {
      if (this.leases.size >= 15) throw new AppError('control_limit', '控制连接已达上限，请等待空闲连接释放。', 429)
      lease = { handle: this.broker.open(target, true, start, 100, 30, owner, signal), until: Date.now() + 5 * 60_000, target: { ...target } }
      this.leases.set(key, lease)
      const created = lease
      void lease.handle.catch(() => { if (this.leases.get(key) === created) this.leases.delete(key) })
    }
    lease.until = Date.now() + 5 * 60_000
    const handle = await lease.handle
    this.auth.assert(login)
    if (signal.aborted) throw new AppError('cancelled', '操作已取消。', 409)
    return handle
  }
  async start(owner: string, target: Target, signal: AbortSignal) {
    const handle = await this.lease(owner, target, signal, true)
    const sessions = await this.sessions(target.workspaceId, target.agentId, signal)
    return { target, session: sessions.sessions.find(session => session.slot === target.slot)!, connected: (await this.broker.readModel(handle.id, owner, undefined, 64, 0, signal)).connected, message: '仅报告会话和连接状态；Hermes 默认始终允许控制，读取屏幕确认普通输入框后可直接发送任务，无需取得或交接控制权。', taskStatus: 'untracked' }
  }
  async read(owner: string, target: Target, cursor: string | undefined, maxBytes: number, waitMs: number, signal: AbortSignal, view: OutputView = 'history') {
    const handle = await this.lease(owner, target, signal)
    const page = await this.broker.readModel(handle.id, owner, cursor, maxBytes, waitMs, signal, view)
    return { target, ...page, observation: 'PTY 终端文字观察，不是结构化 CLI 状态或完成回执。普通任务优先使用 inputCursor；菜单使用 nextCursor 和 coder_send_keys。答案不明确时在 Hermes 聊天询问，再代为提交。目录信任仅限用户已授权的工作区与明确目录。' }
  }
  async readTranscript(target: Target, options: TranscriptOptions, signal: AbortSignal) {
    const login = await this.login(signal)
    const page = await this.broker.readTranscript(target, options, AbortSignal.any([login.signal, signal]))
    this.auth.assert(login)
    return page
  }
  async deliver(owner: string, target: Target, requestId: string, operation: 'task' | 'interrupt', task: string, cursor: string | undefined, signal: AbortSignal, mode: TaskInputMode = 'prompt'): Promise<Delivery> {
    if (operation !== 'task' && operation !== 'interrupt') throw new AppError('invalid_operation', '不支持的投递操作。')
    const inputMode = taskInputMode(mode)
    if (operation === 'task' && (typeof task !== 'string' || !task.trim() || Buffer.byteLength(task) > 15 * 1024 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(task) || /^\s*(?:\/|y\s*$|n\s*$|yes\s*$|no\s*$)/i.test(task))) throw new AppError('invalid_task', '请提供普通任务文本，最多 15 KiB；不接受控制字符、斜杠命令或权限菜单答复。')
    return this.dispatch(owner, target, requestId, JSON.stringify([operation, task, inputMode]), signal,
      async onAttempt => { const handle = await this.lease(owner, target, signal); await this.broker.sendModel(handle.id, owner, operation === 'interrupt' ? '\x03' : task, cursor, signal, onAttempt, inputMode) },
      operation === 'task' ? '任务文本已交给上游连接；不表示已接受、执行或完成。' : '已发送一次 Ctrl+C；不保证远端任务或后台进程已经停止。')
  }
  async sendKeys(owner: string, target: Target, requestId: string, input: KeyStroke, cursor: string | undefined, signal: AbortSignal): Promise<Delivery> {
    const keys = keyStroke(input)
    return this.dispatch(owner, target, requestId, JSON.stringify(['keys', keys]), signal,
      async onAttempt => { const handle = await this.lease(owner, target, signal); await this.broker.sendKeysModel(handle.id, owner, keys, cursor, signal, onAttempt) },
      '按键或回答文字已交给上游连接；请读取新屏幕确认结果，再执行下一步，不表示远端已接受。')
  }
  async stop(owner: string, target: Target, requestId: string, mode: unknown, cursor: string | undefined, waitMs: number, signal: AbortSignal, terminalId?: string): Promise<Delivery> {
    const inputMode = stopMode(mode)
    integer(waitMs, 0, 10_000)
    const result = await this.dispatch(owner, target, requestId, JSON.stringify(['stop', inputMode, terminalId]), signal, async onAttempt => {
      if (terminalId) this.broker.assertWritableTarget(terminalId, target)
      let currentCursor = cursor
      if (terminalId && inputMode === 'graceful' && currentCursor === undefined) {
        currentCursor = (await this.read(owner, target, undefined, 16384, 0, signal, 'viewport')).inputCursor
        this.broker.assertWritableTarget(terminalId, target)
      }
      const observed = await this.broker.stop(owner, target, inputMode, currentCursor, waitMs, signal, onAttempt)
      if (observed.sessionState === 'stopped' || observed.code === 'session_replaced') {
        for (const [key, lease] of this.leases) {
          if (lease.target.workspaceId === target.workspaceId && lease.target.agentId === target.agentId && lease.target.slot === target.slot) this.leases.delete(key)
        }
      }
      return observed
    }, '结束会话操作已交给远端连接。')
    return { ...result, sessionState: result.sessionState ?? 'unknown' }
  }
  private async dispatch(owner: string, target: Target, requestId: string, fingerprint: string, signal: AbortSignal, send: (onAttempt: () => void) => Promise<void | StopObservation>, message: string): Promise<Delivery> {
    const login = await this.login(signal)
    if (!owner || owner.length > 300) throw new AppError('owner_required', '必须从实际 Hermes 对话调用此工具。', 403)
    if (typeof requestId !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(requestId)) throw new AppError('invalid_request', 'requestId 需要 8～100 位字母、数字、下划线或短横线。')
    const key = `${login.generation}:${owner}:${target.workspaceId}:${target.agentId}:${target.slot}:${requestId}`
    const previous = this.requests.get(key)
    if (previous) {
      if (previous.fingerprint !== fingerprint) throw new AppError('request_conflict', '同一 requestId 不得用于不同操作或文本。', 409)
      return previous.result
    }
    for (const [id, request] of this.requests) if (request.settled && request.until < Date.now()) this.requests.delete(id)
    if (this.requests.size >= 1024) throw new AppError('request_limit', '请求记录已达上限；请稍后重试。', 429)
    const entry: RequestRecord = { fingerprint, result: Promise.resolve(undefined as never), until: Date.now() + 15 * 60_000, settled: false }
    this.requests.set(key, entry)
    entry.result = (async (): Promise<Delivery> => {
      let attempted = false
      try {
        const observed = await send(() => { attempted = true })
        return { requestId, target, delivery: attempted ? 'sent' : 'not_sent', message, ...observed, taskStatus: 'untracked' }
      } catch (error) {
        const failure = publicError(error)
        if (failure.code === 'input_backpressure') attempted = false
        return { requestId, target, delivery: attempted ? 'unknown' : 'not_sent', code: failure.code, message: attempted ? '投递结果未知，不会自动重发；请读取终端确认。' : failure.message, taskStatus: 'untracked' }
      } finally { entry.settled = true }
    })()
    return entry.result
  }
  clear(): void {
    for (const lease of this.leases.values()) void lease.handle.then(handle => this.broker.close(handle.id), () => {})
    this.leases.clear(); this.requests.clear()
  }
  dispose(): void { this.disposed = true; this.unregister(); this.clear() }
}
