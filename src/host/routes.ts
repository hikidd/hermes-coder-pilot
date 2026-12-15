export interface ConnectionFetchRoute { path: string; methods: ('GET' | 'POST')[]; requestBody: 'buffered'; fetch(request: Request): Promise<Response> }
import { ROUTES, type Slot, type TerminalAction, type WorkspaceAction, type WorkspaceOperation } from '../shared/contracts.ts'
import { Auth } from './auth.ts'
import { AppError, integer, publicError, record, uuid } from './errors.ts'
import { readLimited } from './coder-api.ts'
import { TerminalBroker } from './terminal-broker.ts'
import { SessionControl, targetOf } from './session-control.ts'
export function createRoutes(auth: Auth, broker: TerminalBroker, control: SessionControl): ConnectionFetchRoute[] {
  const operations = new Map<string, WorkspaceOperation>()
  auth.onReset(() => operations.clear())
  const route = (path: string, method: 'GET' | 'POST', handler: (request: Request, data: Record<string, unknown>, url: URL) => Promise<unknown> | unknown): ConnectionFetchRoute => ({
    path, methods: [method], requestBody: 'buffered',
    fetch: async request => {
      try {
        await auth.ready
        let data: Record<string, unknown> = {}
        if (method === 'POST') {
          if (!request.headers.get('content-type')?.startsWith('application/json')) throw new AppError('content_type', '只接受 JSON 请求。', 415)
          try { data = record(JSON.parse(await readLimited(new Response(request.body), 24 * 1024))) } catch (error) { if (error instanceof AppError) throw error; throw new AppError('invalid_json', '请求不是有效 JSON。') }
        }
        const result = await handler(request, data, new URL(request.url))
        return result instanceof Response ? result : Response.json(result, { headers: { 'Cache-Control': 'no-store' } })
      } catch (error) {
        const failure = publicError(error)
        return Response.json({ error: { code: failure.code, message: failure.message } }, { status: failure.status, headers: { 'Cache-Control': 'no-store' } })
      }
    },
  })
  return [
    route(ROUTES.state, 'GET', () => auth.state()),
    route(ROUTES.login, 'POST', (_, data) => auth.login(data.url, data.token, data.remember === true)),
    route(ROUTES.logout, 'POST', () => auth.logout()),
    route(ROUTES.workspaces, 'GET', async (request, _, url) => {
      const login = auth.require()
      const result = await login.api.workspaces(url.searchParams.get('scope') ?? 'mine', url.searchParams.get('search') ?? '', integer(Number(url.searchParams.get('offset') ?? 0), 0, 100_000), AbortSignal.any([login.signal, request.signal]), login.user.id)
      auth.assert(login); return result
    }),
    route(ROUTES.workspace, 'GET', async (request, _, url) => {
      const login = auth.require(); const result = await login.api.workspace(uuid(url.searchParams.get('id')), AbortSignal.any([login.signal, request.signal])); auth.assert(login); return result
    }),
    route(ROUTES.workspaceAction, 'POST', (_, data) => {
      const login = auth.require(), id = uuid(data.workspaceId)
      if (!['start', 'stop', 'update'].includes(String(data.action))) throw new AppError('invalid_action', '不支持的工作区操作。')
      const previous = operations.get(id)
      if (previous && !['completed', 'failed'].includes(previous.phase)) throw new AppError('workspace_busy', '此工作区已有操作正在执行，请等待完成。', 409)
      const operation: WorkspaceOperation = { action: data.action as WorkspaceAction, phase: 'preparing' }
      operations.set(id, operation)
      const signal = AbortSignal.any([login.signal, AbortSignal.timeout(15 * 60_000)])
      // Continue stop/start on the host even if the view closes or the HTTP request ends.
      void login.api.workspaceAction(id, operation.action, (phase, workspace) => {
        auth.assert(login); operation.phase = phase; operation.workspace = workspace; operation.build = workspace.build
      }, signal).then(workspace => {
        auth.assert(login); operation.workspace = workspace; operation.phase = 'completed'
      }).catch(async error => {
        if (login.signal.aborted) return
        operation.error = signal.aborted ? '操作等待超时，请刷新工作区检查实际状态；不会自动重新提交操作。' : publicError(error).message
        try { const workspace = await login.api.workspace(id, login.signal); auth.assert(login); operation.workspace = workspace } catch {}
        operation.phase = 'failed'
      })
      return { operation }
    }),
    route(ROUTES.workspaceOperation, 'GET', (_, __, url) => {
      auth.require(); return { operation: operations.get(uuid(url.searchParams.get('workspaceId'))) }
    }),
    route(ROUTES.sessions, 'GET', (_, __, url) => broker.sessions(uuid(url.searchParams.get('workspaceId')), uuid(url.searchParams.get('agentId')), url.searchParams.get('fresh') === 'true')),
    route(ROUTES.previews, 'GET', (request, _, url) => broker.sessionPreviews(uuid(url.searchParams.get('workspaceId')), uuid(url.searchParams.get('agentId')), url.searchParams.get('fresh') === 'true', request.signal)),
    route(ROUTES.open, 'POST', (_, data) => broker.open({ workspaceId: uuid(data.workspaceId), agentId: uuid(data.agentId), slot: integer(data.slot, 1, 5) as Slot }, data.readonly === true, data.start === true, integer(data.cols ?? 100, 2, 500), integer(data.rows ?? 30, 2, 300))),
    route(ROUTES.stream, 'GET', (request, _, url) => broker.stream(uuid(url.searchParams.get('id')), request.signal)),
    route(ROUTES.terminalState, 'GET', (_, __, url) => broker.snapshot(uuid(url.searchParams.get('id')))),
    route(ROUTES.action, 'POST', (_, data) => broker.action(data as unknown as TerminalAction)),
    route(ROUTES.close, 'POST', (_, data) => { auth.require(); broker.close(uuid(data.id)); return { closed: true } }),
    route(ROUTES.stop, 'POST', (request, data) => {
      const id = uuid(data.id)
      if (typeof data.requestId !== 'string') throw new AppError('invalid_request', '结束会话需要明确的 requestId。')
      return control.stop(`panel:${id}`, targetOf(data as Parameters<typeof targetOf>[0]), data.requestId, data.mode === undefined ? 'force' : data.mode, undefined, 5000, request.signal, id)
    }),
  ]
}
