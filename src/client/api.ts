import { ROUTES, type ApiErrorBody, type AuthState, type Workspace, type WorkspacePage, type WorkspaceAction, type WorkspaceOperation, type Session, type SessionPreview, type Target, type TerminalHandle, type TerminalAction, type TerminalSnapshot, type SessionStopResult } from '../shared/contracts.ts'
type Rest = <T>(path: string, options?: { method?: string; body?: unknown; timeoutMs?: number }) => Promise<T>
let rest: Rest | undefined
let currentProfile: (() => string) | undefined
export function setRest(value: Rest | undefined, profile?: () => string): void { rest = value; currentProfile = profile }
export class ClientError extends Error { constructor(message: string, readonly code = 'network') { super(message) } }
const namespace = '/api/plugins/coder-pilot'
function suffix(path: string): string {
  if (!path.startsWith(`${namespace}/`)) throw new ClientError('插件接口路径无效。')
  return path.slice(namespace.length)
}
function requestError(error: unknown): ClientError {
  const message = error instanceof Error ? error.message : ''
  const match = message.match(/^(\d{3}):\s*([\s\S]*)$/)
  if (match) {
    try {
      const body = JSON.parse(match[2]!) as ApiErrorBody & { detail?: unknown }
      if (body?.error?.message) return new ClientError(body.error.message, body.error.code)
      if (match[1] === '409' && typeof body.detail === 'string') return new ClientError(body.detail, 'scope')
    } catch { /* 宿主也可能返回非 JSON 错误。 */ }
    return new ClientError(`请求失败（HTTP ${match[1]}）。`)
  }
  return new ClientError('无法连接 Hermes，请检查连接后重试。')
}
export async function request<T>(path: string, data?: object, signal?: AbortSignal): Promise<T> {
  if (!rest) throw new ClientError('Hermes 插件尚未就绪。')
  if (signal?.aborted) throw signal.reason
  const call = rest<T>(suffix(path), { method: data ? 'POST' : 'GET', body: data, timeoutMs: 25_000 })
  try {
    if (!signal) return await call
    return await new Promise<T>((resolve, reject) => {
      const abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
      call.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  } catch (error) { if (signal?.aborted) throw error; throw requestError(error) }
}
function transport(path: string, signal: AbortSignal): Promise<Response> {
  suffix(path)
  const win = window as Window & { __HERMES_BASE_PATH__?: string; __HERMES_AUTH_REQUIRED__?: boolean; __HERMES_UI_SURFACE__?: string }
  const base = (win.__HERMES_BASE_PATH__ || '').replace(/\/+$/, '')
  if (base && (!base.startsWith('/') || base.startsWith('//') || base.split('/').includes('..'))) throw new ClientError('Hermes 基础路径无效。')
  const url = new URL(base + path, window.location.origin)
  if (url.origin !== window.location.origin || (base && !url.pathname.startsWith(`${base}/`))) throw new ClientError('Hermes 接口路径无效。')
  const profile = currentProfile?.()
  if (profile) url.searchParams.set('profile', profile)
  const headers = new Headers()
  if (win.__HERMES_AUTH_REQUIRED__ !== true && win.__HERMES_UI_SURFACE__ === 'webapp') {
    let token = ''
    try { token = sessionStorage.getItem(`hermes.webapp.session.v1:${JSON.stringify([window.location.origin, base])}`) || '' } catch { /* 存储不可用时拒绝无凭证请求。 */ }
    if (!token) throw new ClientError('请重新登录 Hermes 网页。')
    headers.set('X-Hermes-Session-Token', token)
  }
  return fetch(url, { credentials: 'same-origin', headers, signal })
}
export const api = {
  state: () => request<AuthState>(ROUTES.state),
  login: (url: string, token: string, remember: boolean) => request<AuthState>(ROUTES.login, { url, token, remember }),
  logout: () => request<AuthState>(ROUTES.logout, {}),
  workspaces: (scope: string, search: string, offset: number, signal?: AbortSignal) => request<WorkspacePage>(`${ROUTES.workspaces}?${new URLSearchParams({ scope, search, offset: String(offset) })}`, undefined, signal),
  workspace: (id: string, signal?: AbortSignal) => request<Workspace>(`${ROUTES.workspace}?id=${encodeURIComponent(id)}`, undefined, signal),
  workspaceAction: (workspaceId: string, action: WorkspaceAction) => request<{ operation: WorkspaceOperation }>(ROUTES.workspaceAction, { workspaceId, action }),
  workspaceOperation: (workspaceId: string, signal?: AbortSignal) => request<{ operation?: WorkspaceOperation }>(`${ROUTES.workspaceOperation}?workspaceId=${encodeURIComponent(workspaceId)}`, undefined, signal),
  sessions: (workspaceId: string, agentId: string, fresh = false, signal?: AbortSignal) => request<Session[]>(`${ROUTES.sessions}?${new URLSearchParams({ workspaceId, agentId, fresh: String(fresh) })}`, undefined, signal),
  previews: (workspaceId: string, agentId: string, fresh = false, signal?: AbortSignal) => request<SessionPreview[]>(`${ROUTES.previews}?${new URLSearchParams({ workspaceId, agentId, fresh: String(fresh) })}`, undefined, signal),
  open: (target: Target, readonly: boolean, start: boolean) => request<TerminalHandle>(ROUTES.open, { ...target, readonly, start }),
  action: (action: TerminalAction) => request<{ seq: number; writable: boolean }>(ROUTES.action, action),
  close: (id: string) => request<{ closed: boolean }>(ROUTES.close, { id }),
  stop: (id: string, mode: 'graceful' | 'force', target: Target) => request<SessionStopResult>(ROUTES.stop, { id, ...target, mode, requestId: crypto.randomUUID() }),
  terminalState: (id: string, signal: AbortSignal) => request<TerminalSnapshot>(`${ROUTES.terminalState}?id=${encodeURIComponent(id)}`, undefined, signal),
  stream: (id: string, signal: AbortSignal) => transport(`${ROUTES.stream}?id=${encodeURIComponent(id)}`, signal),
}
export function errorMessage(error: unknown): string { return error instanceof Error ? error.message : '操作失败，请重试。' }
