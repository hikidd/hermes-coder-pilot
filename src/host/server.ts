import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { closeSync, constants, openSync } from 'node:fs'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { once } from 'node:events'
import { promisify } from 'node:util'
import { createContext } from '../index.ts'
import { FILE_TOOL_NAMES, TOOL_DEFINITIONS, executeTool } from './tools.ts'
import { ROUTES } from '../shared/contracts.ts'
import { configDefaults, type TerminalConfig } from './session-discovery.ts'

const BODY_LIMIT = 24 * 1024
const IDLE_MS = 60 * 60_000
const MAX_CONTEXTS = 256
const contextPattern = /^(?:[a-f0-9]{32}|[a-f0-9]{64})$/
const ownerPattern = /^[^\u0000-\u001f\u007f-\u009f]{1,300}$/
type Context = ReturnType<typeof createContext>
type Entry = { context: Context; active: number; lastUsed: number }
type Options = { socket: string; secret: string; stateDir: string; terminalConfig?: Partial<TerminalConfig> }

export function parseTerminalConfig(input?: string): TerminalConfig {
  const raw: unknown = input === undefined ? {} : JSON.parse(input)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid terminal configuration')
  const config = raw as Record<string, unknown>
  const keys = ['directory', 'sessionPrefix', 'tmuxSocket', 'terminals']
  if (Object.keys(config).some(key => !keys.includes(key)) ||
    (config.directory !== undefined && typeof config.directory !== 'string') ||
    (config.sessionPrefix !== undefined && typeof config.sessionPrefix !== 'string') ||
    (config.tmuxSocket !== undefined && typeof config.tmuxSocket !== 'string') ||
    (config.terminals !== undefined && typeof config.terminals !== 'boolean')) throw new Error('Invalid terminal configuration')
  return configDefaults(config as Partial<TerminalConfig>)
}

function json(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status, headers: { 'Cache-Control': 'no-store' } })
}
function authorized(value: string | undefined, secret: string): boolean {
  const actual = Buffer.from(value ?? '')
  const expected = Buffer.from(`Bearer ${secret}`)
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}
function readBody(request: IncomingMessage, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0; let tooLarge = false
    const abort = () => { cleanup(); reject(new Error('aborted')) }
    const cleanup = () => { signal.removeEventListener('abort', abort); request.off('data', data); request.off('end', end); request.off('error', fail) }
    const fail = (error: Error) => { cleanup(); reject(error) }
    const data = (chunk: Buffer) => {
      size += chunk.length
      if (size > BODY_LIMIT) { tooLarge = true; chunks.length = 0; cleanup(); request.resume(); reject(new RangeError('body too large')); return }
      chunks.push(chunk)
    }
    const end = () => { cleanup(); if (!tooLarge) resolve(Buffer.concat(chunks)) }
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    request.on('data', data); request.once('end', end); request.once('error', fail)
  })
}

function validateOptions(options: Options): void {
  const validEndpoint = process.platform === 'win32' ? /^[a-f0-9]{64}$/.test(options.secret) : isAbsolute(options.socket)
  if (!validEndpoint || !isAbsolute(options.stateDir) || !options.secret || options.secret.length > 4096) throw new Error('Invalid sidecar configuration')
}

export function createBridge(options: Options) {
  validateOptions(options)
  const terminalConfig = parseTerminalConfig(JSON.stringify(options.terminalConfig ?? {}))
  const entries = new Map<string, Entry>()
  const cleanupIdle = () => {
    const now = Date.now()
    for (const [key, entry] of entries) {
      if (!entry.active && !entry.context.auth.state().authenticated && now - entry.lastUsed >= IDLE_MS) { entry.context.dispose(); entries.delete(key) }
    }
  }
  const timer = setInterval(cleanupIdle, 5 * 60_000); timer.unref()
  let closing = false
  const server = createServer(async (incoming, outgoing) => {
    const controller = new AbortController()
    let entry: Entry | undefined
    const disconnected = () => { if (!outgoing.writableFinished) controller.abort() }
    incoming.once('aborted', disconnected); outgoing.once('close', disconnected)
    try {
      let response: Response
      const pathname = new URL(incoming.url ?? '/', 'http://localhost').pathname
      const method = incoming.method ?? 'GET'
      if (!authorized(incoming.headers.authorization, options.secret)) response = json(401, 'unauthorized', '未授权。')
      else if (pathname === '/health') response = method === 'GET' ? Response.json({ ready: true, pid: process.pid, protocol: 1 }, { headers: { 'Cache-Control': 'no-store' } }) : json(405, 'method_not_allowed', '不支持的请求方法。')
      else if (pathname === '/internal/tool-definitions') response = method === 'GET' ? Response.json(TOOL_DEFINITIONS, { headers: { 'Cache-Control': 'no-store' } }) : json(405, 'method_not_allowed', '不支持的请求方法。')
      else {
        const toolPrefix = '/internal/tools/'
        const toolName = pathname.startsWith(toolPrefix) ? pathname.slice(toolPrefix.length) : undefined
        const routePath = Object.values(ROUTES).includes(pathname as typeof ROUTES[keyof typeof ROUTES])
        const definition = toolName && TOOL_DEFINITIONS.find(tool => tool.name === toolName)
        const routeMethod = routePath ? (['state', 'workspaces', 'workspace', 'workspaceOperation', 'sessions', 'previews', 'stream', 'terminalState'].some(key => ROUTES[key as keyof typeof ROUTES] === pathname) ? 'GET' : 'POST') : undefined
        if (!routePath && !definition) response = json(404, 'not_found', '未找到请求路径。')
        else if (method !== (definition ? 'POST' : routeMethod)) response = json(405, 'method_not_allowed', '不支持的请求方法。')
        else if (definition && !terminalConfig.terminals && !FILE_TOOL_NAMES.has(definition.name)) response = json(403, 'terminals_disabled', '此安装未启用交互终端。')
        else {
          const key = incoming.headers['x-coder-pilot-context']
          const owner = incoming.headers['x-coder-pilot-owner']
          if (typeof key !== 'string' || !contextPattern.test(key)) response = json(400, 'invalid_context', '无效的身份上下文。')
          else if (definition && (typeof owner !== 'string' || !ownerPattern.test(owner))) response = json(403, 'owner_required', '缺少可信对话身份。')
          else {
            entry = entries.get(key)
            if (!entry) {
              cleanupIdle()
              if (entries.size < MAX_CONTEXTS && !closing) { entry = { context: createContext(options.stateDir, key, terminalConfig), active: 0, lastUsed: Date.now() }; entries.set(key, entry) }
            }
            if (!entry) response = json(503, 'context_limit', '身份上下文已达上限。')
            else {
              entry.active++; entry.lastUsed = Date.now()
              let body: Buffer | undefined
              if (method === 'POST') body = await readBody(incoming, controller.signal)
              const headers = new Headers()
              for (const [key, value] of Object.entries(incoming.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(', ') : value)
              const request = new Request(`http://localhost${incoming.url ?? '/'}`, { method, headers, ...(body ? { body: new Uint8Array(body) } : {}), signal: controller.signal })
              if (definition) {
                if (!headers.get('content-type')?.startsWith('application/json')) response = json(415, 'content_type', '只接受 JSON 请求。')
                else {
                  let args: unknown
                  try { args = JSON.parse(body?.toString('utf8') ?? '') } catch { args = undefined }
                  if (args === undefined) response = json(400, 'invalid_json', '请求不是有效 JSON。')
                  else response = Response.json(await executeTool(entry.context.control, definition.name, args, owner as string, controller.signal), { headers: { 'Cache-Control': 'no-store' } })
                }
              } else {
                const route = entry.context.routes.find(item => item.path === pathname)!
                response = await route.fetch(request)
              }
            }
          }
        }
      }
      if (controller.signal.aborted || outgoing.destroyed) return
      outgoing.statusCode = response.status
      response.headers.forEach((value, key) => outgoing.setHeader(key, value))
      if (method === 'HEAD' || !response.body) { outgoing.end(); return }
      const reader = response.body.getReader()
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done || controller.signal.aborted) break
          if (!outgoing.write(chunk.value)) await once(outgoing, 'drain', { signal: controller.signal })
        }
        if (!controller.signal.aborted) outgoing.end()
      } finally { await reader.cancel().catch(() => {}); reader.releaseLock() }
    } catch (error) {
      if (!outgoing.headersSent && !outgoing.destroyed && !controller.signal.aborted) {
        const response = error instanceof RangeError ? json(413, 'too_large', '数据超出大小限制。') : json(500, 'internal', '操作失败。')
        outgoing.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); outgoing.end(await response.text())
      } else if (!outgoing.destroyed && !outgoing.writableFinished) outgoing.destroy()
    } finally {
      if (entry) { entry.active--; entry.lastUsed = Date.now() }
      incoming.off('aborted', disconnected); outgoing.off('close', disconnected)
    }
  })
  return { server, dispose() { closing = true; clearInterval(timer); for (const entry of entries.values()) entry.context.dispose(); entries.clear(); server.closeAllConnections(); server.close() } }
}

async function startWindowsBridge(options: Options) {
  const sid = process.env.HERMES_CODER_USER_SID ?? ''
  const systemRoot = process.env.SystemRoot ?? ''
  if (!/^S-1-(?:\d+-)*\d+$/i.test(sid) || !isAbsolute(systemRoot)) throw new Error('Invalid Windows runtime configuration')
  const portFile = join(dirname(options.stateDir), 'daemon.port')
  const temporary = `${portFile}.${randomUUID()}.tmp`
  const bridge = createBridge(options)
  let stopping: Promise<void> | undefined
  const closeServer = async () => {
    const closed = once(bridge.server, 'close')
    bridge.dispose()
    await closed
  }
  try {
    await new Promise<void>((resolve, reject) => {
      bridge.server.once('error', reject)
      bridge.server.listen(0, '127.0.0.1', () => {
        bridge.server.off('error', reject)
        resolve()
      })
    })
    const address = bridge.server.address()
    if (!address || typeof address === 'string') throw new Error('Invalid loopback address')
    await writeFile(temporary, `${address.port}\n`, { flag: 'wx' })
    await promisify(execFile)(join(systemRoot, 'System32', 'icacls.exe'), [temporary, '/grant:r', `*${sid}:(F)`, '/inheritance:r'], { windowsHide: true, timeout: 5000 })
    await rename(temporary, portFile)
  } catch (error) {
    await closeServer()
    await unlink(temporary).catch(() => {})
    throw error
  }
  const stop = () => stopping ??= (async () => {
    try {
      await unlink(portFile)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    } finally {
      await closeServer()
    }
  })()
  return { ...bridge, stop }
}

export async function startBridge(options: Options) {
  validateOptions(options)
  parseTerminalConfig(JSON.stringify(options.terminalConfig ?? {}))
  await mkdir(options.stateDir, { recursive: true, mode: 0o700 })
  const directory = await lstat(options.stateDir)
  if (!directory.isDirectory() || directory.isSymbolicLink()) throw new Error('Invalid state directory')
  if (process.platform === 'win32') return startWindowsBridge(options)
  await chmod(options.stateDir, 0o700)
  try { await lstat(options.socket); throw new Error('Socket path already exists') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  // libuv 会在关闭管道时无条件 unlink 绑定路径。使用目录 fd 绑定，关闭 fd 后
  // 让该路径失效，再按 inode 检查实际路径，避免删除后来替换的文件。
  let directoryFd = openSync(dirname(options.socket), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  const bridge = createBridge(options)
  let socket: Awaited<ReturnType<typeof lstat>> | undefined
  const boundPath = `/proc/self/fd/${directoryFd}/${basename(options.socket)}`
  try {
    const previousUmask = process.umask(0o077)
    try { await new Promise<void>((resolve, reject) => { bridge.server.once('error', reject); bridge.server.listen(boundPath, () => { bridge.server.off('error', reject); resolve() }) }) } finally { process.umask(previousUmask) }
    socket = await lstat(options.socket)
    if (!socket.isSocket()) throw new Error('Invalid socket')
    await chmod(options.socket, 0o600)
    const owned = socket
    let stopped = false
    const stop = async () => {
      if (stopped) return
      stopped = true
      closeSync(directoryFd); directoryFd = -1
      const guard = openSync('/dev/null', 'r')
      const closed = once(bridge.server, 'close')
      bridge.dispose()
      try { await closed } finally { closeSync(guard) }
      try { const current = await lstat(options.socket); if (current.isSocket() && current.dev === owned.dev && current.ino === owned.ino) await unlink(options.socket) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    }
    return { ...bridge, stop }
  } catch (error) {
    if (directoryFd >= 0) closeSync(directoryFd)
    const guard = openSync('/dev/null', 'r')
    bridge.dispose(); closeSync(guard)
    if (socket?.isSocket()) {
      try { const current = await lstat(options.socket); if (current.isSocket() && current.dev === socket.dev && current.ino === socket.ino) await unlink(options.socket) } catch {}
    }
    throw error
  }
}

async function main() {
  const bridge = await startBridge({ socket: process.env.HERMES_CODER_SOCKET ?? '', secret: process.env.HERMES_CODER_BRIDGE_SECRET ?? '', stateDir: process.env.HERMES_CODER_STATE_DIR ?? '', terminalConfig: parseTerminalConfig(process.env.HERMES_CODER_TERMINAL_CONFIG) })
  let stopping = false
  const stop = () => { if (stopping) return; stopping = true; void bridge.stop().then(() => { process.exitCode = 0 }, () => { process.exitCode = 1 }) }
  process.once('SIGTERM', stop); process.once('SIGINT', stop)
  if (process.platform === 'win32') process.once('SIGBREAK', stop)
  process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, protocol: 1 }) + '\n')
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void main().catch(() => { process.stderr.write('无法启动 coder-pilot sidecar。\n'); process.exitCode = 1 })
