import { SLOTS } from '../../src/shared/contracts.ts'
import { initPacket, readInitOnce } from './coder-init.ts'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
export const USER = '11111111-1111-4111-8111-111111111111'
export const WORKSPACE = '22222222-2222-4222-8222-222222222222'
export const AGENT = '33333333-3333-4333-8333-333333333333'
export const TEST_TOKEN = 'synthetic-test-token-not-a-credential'
export function workspaceData(id = WORKSPACE, name = 'terminal-lab', status = 'running') {
  return { id, name, owner_name: 'demo-user', template_name: 'pure-ai', updated_at: '2026-11-11T02:00:00Z', health: { healthy: true }, latest_build: { status, build_number: 12, resources: [{ agents: [{ id: AGENT, name: 'main', status: status === 'running' ? 'connected' : 'disconnected', operating_system: 'linux', architecture: 'amd64', directory: '/home/coder/workspace', environment_variables: { DO_NOT_EXPOSE: 'private-agent-env' }, lifecycle_state: 'ready' }] }] } }
}
export async function startMock(options: { port?: number; realPty?: boolean; ptyEnv?: NodeJS.ProcessEnv; probeCloses?: number; initReadChunkBytes?: number; agentIds?: string[]; workspaces?: ReturnType<typeof workspaceData>[]; sharedWorkspaceIds?: string[]; groupSharedWorkspaceIds?: string[]; userFilter?: 'supported' | 'rejected' | 'owned'; sharedStatus?: number; tmuxSockets?: ('default' | 'claude')[]; exitBehavior?: 'exit' | 'ignore'; stopProbeFrames?: (nonce: string, slot: number) => readonly (string | Buffer)[]; probeFrames?: (nonce: string, agentId: string) => readonly (string | Buffer)[] } = {}) {
  const messages: { data?: string; width?: number; height?: number }[] = []
  let probeCloses = options.probeCloses ?? 0
  const ptyRequests: { agentId: string; backendType: string | null }[] = []
  const commands: string[] = []; const workspaceQueries: { q: string; offset: number }[] = []; const sockets = new Set<WebSocket>(); let tokenValid = true
  const startedSlots = new Set([1])
  const terminalSockets = new Map<WebSocket, number>()
  const endSlot = (slot: number) => {
    startedSlots.delete(slot)
    for (const [socket, current] of terminalSockets) if (slot === current) socket.close(1000)
  }
  const server = createServer((req, res) => {
    res.setHeader('Connection', 'close')
    const url = new URL(req.url!, 'http://localhost')
    if (url.pathname === '/cli-auth') { res.end('<h1>Mock Coder CLI auth</h1><p>Synthetic local test deployment</p>'); return }
    if (req.headers['coder-session-token'] !== TEST_TOKEN || !tokenValid) { res.writeHead(401, { 'Content-Type': 'application/json' }); res.end('{"message":"Unauthorized"}'); return }
    res.setHeader('Content-Type', 'application/json')
    if (url.pathname.endsWith('/users/me')) res.end(JSON.stringify({ id: USER, username: 'demo-user', name: '本地联调账户' }))
    else if (url.pathname.endsWith('/workspaces')) {
      let workspaces = options.workspaces ?? [workspaceData(), workspaceData('44444444-4444-4444-8444-444444444444', 'frontend-lab', 'stopped'), workspaceData('55555555-5555-4555-8555-555555555555', 'api-service', 'starting')]
      const query = url.searchParams.get('q') ?? ''
      workspaceQueries.push({ q: query, offset: Number(url.searchParams.get('offset') ?? 0) })
      if (query.includes('user:me') && options.userFilter === 'rejected') { res.writeHead(400); res.end('{"message":"unsupported user filter"}'); return }
      if (query.includes('shared_with_user:') && options.sharedStatus) { res.writeHead(options.sharedStatus); res.end('{"message":"shared query failed"}'); return }
      if (query.includes('owner:me')) workspaces = workspaces.filter(workspace => workspace.owner_name === 'demo-user')
      if (query.includes('user:me')) workspaces = workspaces.filter(workspace => workspace.owner_name === 'demo-user' || options.userFilter !== 'owned' && (options.sharedWorkspaceIds?.includes(workspace.id) || options.groupSharedWorkspaceIds?.includes(workspace.id)))
      if (query.includes(`shared_with_user:${USER}`)) workspaces = workspaces.filter(workspace => options.sharedWorkspaceIds?.includes(workspace.id))
      const search = query.replace('owner:me', '').replace('user:me', '').replace(/shared_with_user:[\w-]+/, '').trim()
      if (search) workspaces = workspaces.filter(workspace => workspace.name.includes(search))
      const count = workspaces.length, offset = Number(url.searchParams.get('offset') ?? 0), limit = Number(url.searchParams.get('limit') ?? 50)
      res.end(JSON.stringify({ workspaces: workspaces.slice(offset, offset + limit), count }))
    } else if (url.pathname.includes('/workspaces/')) {
      const id = url.pathname.split('/').at(-1)
      const workspace = options.workspaces ? options.workspaces.find(workspace => workspace.id === id) : workspaceData(id)
      if (!workspace) { res.writeHead(404); res.end('{}') } else res.end(JSON.stringify(workspace))
    }
    else { res.writeHead(404); res.end('{}') }
  })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    const agentPath = new URL(req.url!, 'http://localhost').pathname
    if (req.headers['coder-session-token'] !== TEST_TOKEN || !tokenValid || !(options.agentIds ?? [AGENT]).some(id => agentPath === `/api/v2/workspaceagents/${id}/pty`)) { socket.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return }
    wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req))
  })
  wss.on('connection', (ws, request) => {
    sockets.add(ws); ws.once('close', () => sockets.delete(ws))
    const url = new URL(request.url!, 'http://localhost'); const command = url.searchParams.get('command') ?? ''; commands.push(command)
    const agentId = url.pathname.split('/').at(-2)!
    ptyRequests.push({ agentId, backendType: url.searchParams.get('backend_type') })
    if (options.initReadChunkBytes !== undefined) {
      const packet = initPacket(command, url.searchParams.get('reconnect')!, Number(url.searchParams.get('height')), Number(url.searchParams.get('width')), url.searchParams.get('backend_type') ?? '')
      if (!readInitOnce(packet, options.initReadChunkBytes)) { ws.close(1000); return }
    }
    if (options.realPty) {
      const child = spawn('python3', ['-I', fileURLToPath(new URL('./pty_bridge.py', import.meta.url)), command], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ...options.ptyEnv } })
      child.stdout.on('data', (data: Buffer) => { if (ws.readyState === ws.OPEN) ws.send(data) })
      child.on('error', () => ws.close()); child.on('close', () => { if (ws.readyState === ws.OPEN) ws.close() }) // Wait for stdout to drain, not merely process exit.
      child.stdin.on('error', () => {})
      ws.on('message', data => { try { const frame = JSON.parse(data.toString()); messages.push(frame); child.stdin.write(JSON.stringify(frame) + '\n') } catch {} })
      ws.once('close', () => child.stdin.end())
      return
    }
    const attachmentProbe = command.match(/DSH_ATTACHED_END_([a-f\d]+)/)
    if (attachmentProbe) {
      const slot = Number(command.match(/claude-([1-9])/)?.[1] ?? 1)
      const candidates = options.tmuxSockets ?? ['default']
      const attached = [...terminalSockets].some(([socket, current]) => current === slot && socket.readyState === socket.OPEN)
      const result = attached && startedSlots.has(slot) && candidates.length === 1 ? `SOCKET:${candidates[0]}` : 'ERROR:tmux'
      ws.send(`\nDSH_ATTACHED_${attachmentProbe[1]}\n${result}\nDSH_ATTACHED_END_${attachmentProbe[1]}\n`); ws.close(1000); return
    }
    const socketProbe = command.match(/DSH_SOCKET_END_([a-f\d]+)/)
    if (socketProbe) {
      const sockets = options.tmuxSockets ?? ['default']
      ws.send(`\nDSH_SOCKET_${socketProbe[1]}\n${sockets.length > 1 ? 'ERROR:ambiguous' : `SOCKET:${sockets[0] ?? 'default'}`}\nDSH_SOCKET_END_${socketProbe[1]}\n`); ws.close(1000); return
    }
    const preview = command.match(/DSH_PREVIEW_END_([a-f\d]+)/)
    if (preview) {
      const b64 = (text: string) => Buffer.from(text).toString('base64')
      const rows = [...startedSlots].map(slot => `${slot}|${b64('/workspace/fixture-project')}|${Math.floor(Date.now() / 1000)}|${b64('Persistent interactive fixture (not Claude)\n最近输出：本地合成测试会话已就绪。\nfixture> ')}|0`)
      ws.send(`\nDSH_PREVIEW_${preview[1]}\n${rows.join('\n')}\nDSH_PREVIEW_END_${preview[1]}\n`); ws.close(1000); return
    }
    const stopProbe = command.match(/DSH_STOP_END_([a-f\d]+)/)
    const kill = command.match(/DSH_KILL_END_([a-f\d]+)/)
    const slot = Number(command.match(/claude-([1-9])/)?.[1] ?? 1)
    if (stopProbe) {
      if (options.stopProbeFrames) { for (const frame of options.stopProbeFrames(stopProbe[1]!, slot)) ws.send(frame) }
      else ws.send(`\nDSH_STOP_${stopProbe[1]}\n${startedSlots.has(slot) ? `SESSION:23456|$${slot}|1700000000` : 'ABSENT'}\nDSH_STOP_END_${stopProbe[1]}\n`)
      ws.close(1000); return
    }
    if (kill) {
      endSlot(slot)
      ws.send(`\nDSH_KILL_${kill[1]}\nSENT\nDSH_KILL_END_${kill[1]}\n`); ws.close(1000); return
    }
    const probe = command.match(/DSH_END_([a-f\d]+)/)
    const cleanup = command.match(/DSH_CLEAN_([a-f\d]+)/)
    const b64 = (text: string) => Buffer.from(text + '\n').toString('base64')
    if (probe && probeCloses > 0) { --probeCloses; ws.close(); return }
    if (probe && options.probeFrames) { for (const frame of options.probeFrames(probe[1]!, agentId)) ws.send(frame); ws.close(1000, 'synthetic probe finished'); return }
    if (probe) {
      const rows = SLOTS.map(slot => startedSlots.has(slot) ? `${slot}|1|1|${b64(slot === 1 ? '⏳ | 1 | 终端交互验证' : `测试启动 cc${slot}`)}|${b64('✳ 终端交互验证')}|${b64('fixture')}` : `${slot}|0|0|||`)
      ws.send(`\r\nDSH_BEGIN_${probe[1]}\r\n${rows.join('\r\n')}\r\nDSH_END_${probe[1]}\r\n`); ws.close(1000); return
    }
    const launch = command.match(/(?:exec|eval) cc([1-9])/); if (launch) startedSlots.add(Number(launch[1]))
    if (cleanup) { ws.send(`DSH_CLEAN_${cleanup[1]}`); return }
    const nonce = command.match(/DSH_([a-f\d]+):/)
    terminalSockets.set(ws, slot); ws.once('close', () => terminalSockets.delete(ws))
    ws.send(`\x1eDSH_${nonce?.[1]}:12345\x1f\x1b[2J\x1b[H\x1b[36mPersistent interactive fixture (not Claude)\x1b[0m\r\nSession identity: fixture-01\r\nCommands: confirm / long / status\r\nfixture> `)
    let buffer = ''; let approval = false
    ws.on('message', raw => {
      const frame = JSON.parse(raw.toString()); messages.push(frame)
      if (!frame.data) return
      if (frame.data.includes('\x03')) { ws.send('^C\r\nInterrupted fixture operation; session preserved.\r\nfixture> '); buffer = ''; return }
      buffer += frame.data; ws.send(frame.data.replaceAll('\r', '\r\n'))
      while (buffer.includes('\r')) {
        const index = buffer.indexOf('\r'); const input = buffer.slice(0, index).trim(); buffer = buffer.slice(index + 1)
        if (approval) { ws.send((input === 'y' ? 'APPROVED' : 'REJECTED') + '\r\nfixture> '); approval = false }
        else if (input === 'confirm') { approval = true; ws.send('Allow fixture action? [y/n] ') }
        else if (input === '/exit' && options.exitBehavior !== 'ignore') { endSlot(slot); return }
        else if (input === 'long') ws.send('Working… Press Ctrl+C to interrupt.\r\n')
        else ws.send('Session identity: fixture-01\r\nfixture> ')
      }
    })
  })
  const first = options.port ?? Number(process.env.SESSION_PORT_RANGE_START ?? 3112); const last = options.port ?? Number(process.env.SESSION_PORT_RANGE_END ?? 3199)
  let port = first
  for (; port <= last; port++) {
    try { await new Promise<void>((resolve, reject) => { const error = (err: Error) => { server.off('listening', ready); reject(err) }; const ready = () => { server.off('error', error); resolve() }; server.once('error', error); server.once('listening', ready); server.listen(port, '127.0.0.1') }); break } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || port === last) throw error }
  }
  return { url: `http://127.0.0.1:${port}`, messages, commands, workspaceQueries, ptyRequests, sockets, invalidate: () => { tokenValid = false }, close: async () => { for (const socket of sockets) socket.terminate(); await new Promise<void>(resolve => wss.close(() => resolve())); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
if (import.meta.main) {
  const port = Number(process.env.MOCK_CODER_PORT)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('必须显式设置有效的 MOCK_CODER_PORT。')
  const mock = await startMock({ port })
  console.log(`Mock Coder (synthetic only): ${mock.url}`)
  process.once('SIGTERM', () => void mock.close())
}
