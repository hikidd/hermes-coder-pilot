import { setTimeout as delay } from 'node:timers/promises'
import type { Agent, User, Workspace, WorkspaceAction, WorkspaceOperation, WorkspacePage } from '../shared/contracts.ts'
import { AppError, record, text, uuid } from './errors.ts'

export function normalizeUrl(input: unknown): string {
  if (typeof input !== 'string' || input.length > 2048) throw new AppError('invalid_url', '请输入完整的 Coder HTTP(S) 服务地址。')
  let url: URL
  try { url = new URL(input.trim()) } catch { throw new AppError('invalid_url', '请输入完整的 Coder HTTP(S) 服务地址。') }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new AppError('invalid_url', '服务地址只允许 HTTP(S)，不能包含凭证、查询参数或片段。')
  return url.href.replace(/\/+$/, '')
}
export function apiUrl(base: string, path: string): URL { return new URL(`${base}/${path.replace(/^\/+/, '')}`) }
export function normalizeToken(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 4096 || /[^\x21-\x7e]/.test(value.trim())) throw new AppError('invalid_token', '请输入有效的 Token（不能包含空白或控制字符）。')
  return value.trim()
}
export async function readLimited(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks: Uint8Array[] = []; let bytes = 0
  try {
    for (;;) {
      const chunk = await reader.read(); if (chunk.done) break
      bytes += chunk.value.byteLength
      if (bytes > limit) throw new AppError('too_large', '数据超出大小限制，请缩小查询范围。', 413)
      chunks.push(chunk.value)
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
  return Buffer.concat(chunks).toString('utf8')
}
export class CoderApi {
  constructor(readonly url: string, readonly token: string, private readonly doFetch: typeof fetch = fetch) {}
  async get(path: string, signal?: AbortSignal): Promise<unknown> { return this.request(path, undefined, signal) }
  private async request(path: string, data?: object, signal?: AbortSignal): Promise<unknown> {
    try {
      const response = await this.doFetch(apiUrl(this.url, `api/v2/${path}`), {
        method: data ? 'POST' : 'GET', body: data ? JSON.stringify(data) : undefined,
        headers: { 'Coder-Session-Token': this.token, Accept: 'application/json', ...(data ? { 'Content-Type': 'application/json' } : {}) }, redirect: 'manual',
        signal: AbortSignal.any([AbortSignal.timeout(45_000), ...(signal ? [signal] : [])]),
      })
      if (response.status >= 300 && response.status < 400) { await response.body?.cancel(); throw new AppError('redirect', 'Coder API 返回了重定向。请填写最终服务地址；不会将 Token 转发到其他地址。', 502) }
      if (!response.ok) {
        await response.body?.cancel()
        const messages: Record<number, string> = { 400: data ? 'Coder 未接受此操作。模板可能需要填写新参数，请在 Coder 中检查参数后重试。' : 'Coder 查询参数不受支持。', 401: 'Token 已失效，请重新登录。', 403: '当前账户没有执行此操作的权限。', 404: '目标不存在或已被删除。', 409: '工作区状态已改变或正在构建，请刷新后重试。' }
        throw new AppError(`coder_${response.status}`, messages[response.status] ?? `Coder 服务返回 HTTP ${response.status}，请稍后重试。`, response.status >= 400 && response.status < 500 ? response.status : 502)
      }
      try { return JSON.parse(await readLimited(response, 4 * 1024 * 1024)) } catch (error) { if (error instanceof AppError) throw error; throw new AppError('invalid_data', 'Coder 返回的不是有效 JSON。', 502) }
    } catch (error) {
      if (error instanceof AppError) throw error
      if (signal?.aborted) throw new AppError('cancelled', '请求已取消。', 409)
      throw new AppError('network', '无法连接 Coder：请检查网络、服务地址与 TLS 证书（不会忽略证书校验）。', 502)
    }
  }
  async user(signal?: AbortSignal): Promise<User> {
    const data = record(await this.get('users/me', signal))
    return { id: uuid(data.id), username: text(data.username), name: text(data.name) }
  }
  private async workspacePage(query: string, offset: number, signal?: AbortSignal): Promise<WorkspacePage> {
    const q = new URLSearchParams({ q: query, limit: '50', offset: String(offset) })
    const data = record(await this.get(`workspaces?${q}`, signal))
    if (!Array.isArray(data.workspaces)) throw new AppError('invalid_data', 'Coder 工作区列表格式不正确。', 502)
    return { workspaces: data.workspaces.map(projectWorkspace), count: typeof data.count === 'number' ? data.count : data.workspaces.length, limit: 50, offset }
  }
  private async workspaceList(query: string, signal: AbortSignal): Promise<Workspace[]> {
    const workspaces: Workspace[] = []
    for (let offset = 0; offset <= 100_000;) {
      const page = await this.workspacePage(query, offset, signal)
      workspaces.push(...page.workspaces); offset += page.workspaces.length
      if (offset >= page.count) return workspaces
      if (!page.workspaces.length) throw new AppError('invalid_data', 'Coder 工作区分页数据不完整，请刷新重试。', 502)
    }
    throw new AppError('too_large', '工作区数量超出查询限制，请按名称缩小范围。', 413)
  }
  async workspaces(scope: string, search: string, offset: number, signal?: AbortSignal, userId?: string): Promise<WorkspacePage> {
    const name = search.replace(/[\r\n]/g, ' ').slice(0, 200).trim()
    if (scope === 'all') return this.workspacePage(name, offset, signal)
    const requestSignal = AbortSignal.any([AbortSignal.timeout(60_000), ...(signal ? [signal] : [])])
    const currentUser = uuid(userId ?? (await this.user(requestSignal)).id)
    const query = (filter: string) => `${filter} ${name}`.trim()
    // Dashboard's "include shared" is user:me; older deployments reject it.
    // Also read the explicit shared filter used by Coder Remote, then deduplicate.
    const personal = this.workspaceList(query('user:me'), requestSignal).catch(error => {
      if (!(error instanceof AppError) || error.code !== 'coder_400') throw error
      return this.workspaceList(query('owner:me'), requestSignal)
    })
    const shared = this.workspaceList(query(`shared_with_user:${currentUser}`), requestSignal).catch(error => {
      if (!(error instanceof AppError) || error.code !== 'coder_400') throw error
      return []
    })
    const lists = await Promise.all([personal, shared])
    const workspaces = [...new Map(lists.flat().map(workspace => [workspace.id, workspace])).values()]
    return { workspaces: workspaces.slice(offset, offset + 50), count: workspaces.length, limit: 50, offset }
  }
  async workspace(id: string, signal?: AbortSignal): Promise<Workspace> { return projectWorkspace(await this.get(`workspaces/${uuid(id)}`, signal)) }
  async workspaceAction(id: string, action: WorkspaceAction, report: (phase: WorkspaceOperation['phase'], workspace: Workspace) => void, signal: AbortSignal): Promise<Workspace> {
    id = uuid(id)
    const raw = record(await this.get(`workspaces/${id}`, signal)), build = record(raw.latest_build)
    const status = text(build.status), running = status === 'running'
    const canStart = ['stopped', 'failed', 'canceled'].includes(status)
    if (action === 'stop' ? !running : action === 'start' ? !canStart : !running && !canStart) throw new AppError('workspace_busy', '当前工作区状态不支持此操作，请刷新后重试。', 409)
    let version = action === 'stop' ? undefined : uuid(build.template_version_id)
    if (action === 'update') {
      const template = record(await this.get(`templates/${uuid(raw.template_id)}`, signal))
      version = uuid(template.active_version_id)
      if (version === uuid(build.template_version_id)) throw new AppError('up_to_date', '此工作区已使用模板的当前启用版本，无需更新。', 409)
    }
    let expectedBuild = uuid(build.id)
    const submit = async (transition: 'start' | 'stop') => {
      signal.throwIfAborted()
      const submitted = record(await this.request(`workspaces/${id}/builds`, { transition, ...(transition === 'start' ? { template_version_id: version } : {}) }, signal))
      expectedBuild = uuid(submitted.id)
      report(transition === 'stop' ? 'stopping' : 'starting', projectWorkspace({ ...raw, latest_build: submitted }))
      await this.waitForBuild(expectedBuild, signal)
    }
    if (action === 'stop' || action === 'update' && running) await submit('stop')
    if (action !== 'stop') {
      // Recheck the exact build before starting, so another client's build is never overwritten.
      const latest = record(await this.get(`workspaces/${id}`, signal)), latestBuild = record(latest.latest_build)
      if (uuid(latestBuild.id) !== expectedBuild || !['stopped', 'failed', 'canceled'].includes(text(latestBuild.status))) throw new AppError('workspace_changed', '工作区已被其他操作改变，已停止后续启动；请刷新后检查。', 409)
      await submit('start')
    }
    return this.workspace(id, signal)
  }
  private async waitForBuild(id: string, signal: AbortSignal): Promise<void> {
    for (;;) {
      const build = record(await this.get(`workspacebuilds/${uuid(id)}`, signal)), job = record(build.job)
      if (job.status === 'succeeded') return
      if (job.status === 'failed' || job.status === 'canceled' || ['failed', 'canceled', 'canceling'].includes(text(build.status))) throw new AppError('build_failed', 'Coder 构建失败或已取消，后续操作已停止。请在 Coder 中查看构建日志。', 409)
      await delay(1500, undefined, { signal })
    }
  }
  async target(workspaceId: string, agentId: string, signal?: AbortSignal): Promise<{ workspace: Workspace; agent: Agent }> {
    const workspace = await this.workspace(workspaceId, signal)
    const agent = workspace.agents.find(agent => agent.id === uuid(agentId))
    if (!agent) throw new AppError('wrong_agent', '此 Agent 不属于该工作区当前构建。', 403)
    if (workspace.status !== 'running' || agent.status !== 'connected') throw new AppError('offline', '工作区或 Agent 尚未在线；插件不会自动启动工作区。', 409)
    return { workspace, agent }
  }
}
export function projectWorkspace(value: unknown): Workspace {
  const data = record(value); const build = record(data.latest_build); const health = data.health && typeof data.health === 'object' ? record(data.health) : {}
  const resources = Array.isArray(build.resources) ? build.resources : []
  const agents = resources.flatMap(resource => { const data = record(resource); return Array.isArray(data.agents) ? data.agents.map(projectAgent) : [] })
  return { id: uuid(data.id), name: text(data.name), owner: text(data.owner_name), template: text(data.template_display_name || data.template_name), status: text(build.status), healthy: health.healthy === true, build: typeof build.build_number === 'number' ? build.build_number : 0, updatedAt: text(data.updated_at), agents, outdated: data.outdated === true }
}
function projectAgent(value: unknown): Agent {
  const data = record(value)
  return { id: uuid(data.id), name: text(data.name), status: text(data.status), os: text(data.operating_system), arch: text(data.architecture), directory: text(data.directory), expandedDirectory: text(data.expanded_directory), lifecycle: text(data.lifecycle_state) }
}
