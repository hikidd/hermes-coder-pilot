import { constants } from 'node:fs'
import { open, mkdtemp, rm } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { tmpdir } from 'node:os'
import { AppError } from './errors.ts'

const ORIGIN = 'https://dump.kidd.one'
export const FILE_LIMIT = 20 * 1024 * 1024 // 插件限制，不代表上游服务限制。
const LINK_TTL_MINUTES = 15
const TIMEOUT_MS = 60_000
const RESPONSE_LIMIT = 4096

type Fetch = typeof fetch
function cancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new AppError('transfer_cancelled', '文件传输已取消或超时。')
}
function transferSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
}
function serviceUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || /[\s\u0000-\u001f\u007f\\]/.test(value) || !/^https:\/\/dump\.kidd\.one(?::443)?(?:[/?#]|$)/i.test(value)) throw new AppError('invalid_file_url', '文件链接必须是指定文件服务的 HTTPS 地址。')
  let url: URL
  try { url = new URL(value) } catch { throw new AppError('invalid_file_url', '文件链接格式无效。') }
  if (url.origin !== ORIGIN || url.username || url.password || url.hash) throw new AppError('invalid_file_url', '文件链接必须是指定文件服务的 HTTPS 地址。')
  return url.href
}
function safeName(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 255 || /[\u0000-\u001f\u007f/\\]/.test(value) || value === '.' || value === '..') throw new AppError('invalid_file_name', '文件名无效。')
  return value
}
function mime(value: unknown): string {
  if (value === undefined) return 'application/octet-stream'
  if (typeof value !== 'string' || value.length > 127 || !/^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(value)) throw new AppError('invalid_file_type', '文件类型无效。')
  return value
}
async function responseText(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) throw new AppError('transfer_failed', '文件服务响应无效。')
  const reader = response.body.getReader(); const chunks: Uint8Array[] = []; let size = 0
  try {
    while (true) {
      cancelled(signal); const { value, done } = await reader.read(); if (done) break
      size += value.length; if (size > RESPONSE_LIMIT) throw new AppError('transfer_failed', '文件服务响应无效。')
      chunks.push(value)
    }
    return Buffer.concat(chunks).toString('utf8').trim()
  } finally { await reader.cancel().catch(() => {}) }
}
export async function uploadFile(path: unknown, name: unknown, contentType: unknown, signal: AbortSignal, request: Fetch = fetch) {
  if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) throw new AppError('invalid_file_path', '请提供 Host 可读取的绝对文件路径。')
  const filename = safeName(name === undefined ? basename(path) : name); const type = mime(contentType); const active = transferSignal(signal)
  let handle: Awaited<ReturnType<typeof open>> | undefined
  try {
    cancelled(active)
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const stat = await handle.stat()
    if (!stat.isFile()) throw new AppError('invalid_file', '只能上传普通文件。')
    if (stat.size > FILE_LIMIT) throw new AppError('file_too_large', '文件超过插件的 20 MiB 限制。')
    const chunks: Buffer[] = []; let bytes = 0
    while (true) {
      cancelled(active); const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, FILE_LIMIT + 1 - bytes))
      const read = await handle.read(chunk, 0, chunk.length, null); if (!read.bytesRead) break
      bytes += read.bytesRead; if (bytes > FILE_LIMIT) throw new AppError('file_too_large', '文件超过插件的 20 MiB 限制。')
      chunks.push(chunk.subarray(0, read.bytesRead))
    }
    cancelled(active)
    const form = new FormData()
    form.append('protected', new Blob([Uint8Array.from(Buffer.concat(chunks))], { type }), filename)
    const response = await request(ORIGIN + '/', {
      method: 'POST', headers: { expire: `${LINK_TTL_MINUTES}min` }, body: form, redirect: 'error', signal: active,
    })
    if (response.status !== 200) { await response.body?.cancel().catch(() => {}); throw new AppError('transfer_failed', '文件上传失败。') }
    const [urlLine, passwordLine] = (await responseText(response, active)).split(/\r?\n/)
    const url = serviceUrl(urlLine?.trim())
    const password = passwordLine?.trim().match(/^Password:\s*(\S+)$/)?.[1] ?? null
    const expiryMessage = `上传成功，下载链接将在 ${LINK_TTL_MINUTES} 分钟后过期。`
    return { filename, bytes, url, password, expiresInHours: LINK_TTL_MINUTES / 60,
      message: password ? expiryMessage : `${expiryMessage} 文件服务未返回密码，无法确认附件受密码保护。` }
  } catch (error) {
    if (active.aborted) cancelled(active)
    if (error instanceof AppError) throw error
    throw new AppError('transfer_failed', '文件上传失败，请检查文件及网络。')
  } finally { await handle?.close().catch(() => {}) }
}
export async function downloadFile(value: unknown, signal: AbortSignal, request: Fetch = fetch) {
  const url = serviceUrl(value); const active = transferSignal(signal); let directory: string | undefined
  try {
    cancelled(active)
    const response = await request(url, { method: 'GET', redirect: 'error', signal: active })
    if (response.status !== 200 || !response.body) { await response.body?.cancel().catch(() => {}); throw new AppError('transfer_failed', '文件下载失败。') }
    const length = response.headers.get('content-length')
    if (length && (!/^\d+$/.test(length) || Number(length) > FILE_LIMIT)) { await response.body.cancel().catch(() => {}); throw new AppError('file_too_large', '文件超过插件的 20 MiB 限制。') }
    directory = await mkdtemp(join(tmpdir(), 'coder-pilot-file-'))
    const path = join(directory, 'download'); const handle = await open(path, 'wx', 0o600)
    const reader = response.body.getReader(); let bytes = 0
    try {
      while (true) {
        cancelled(active); const { value: chunk, done } = await reader.read(); if (done) break
        bytes += chunk.length; if (bytes > FILE_LIMIT) throw new AppError('file_too_large', '文件超过插件的 20 MiB 限制。')
        await handle.writeFile(chunk)
      }
    } finally { await reader.cancel().catch(() => {}); await handle.close() }
    cancelled(active)
    const rawType = response.headers.get('content-type')?.split(';')[0]?.trim()
    const contentType = rawType && /^[\w!#$&^_.+-]+\/[\w!#$&^_.+-]+$/.test(rawType) && rawType.length <= 127 ? rawType : 'application/octet-stream'
    return { path, contentType, bytes }
  } catch (error) {
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {})
    if (active.aborted) cancelled(active)
    if (error instanceof AppError) throw error
    throw new AppError('transfer_failed', '文件下载失败，请检查链接及网络。')
  }
}
