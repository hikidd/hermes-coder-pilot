// 真实文件服务回归：通过构建后的插件工具上传合成数据，再验证密码保护与可重复下载。
import { request } from 'node:http'
import { mkdtemp, writeFile, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'

const root = fileURLToPath(new URL('../', import.meta.url))
const hostPath = resolve(process.argv[2] ?? join(root, 'lib/host.mjs'))
const outputPath = resolve(process.argv[3] ?? join(root, 'artifacts/file-service-dump-verification.json'))
const { startBridge } = await import(pathToFileURL(hostPath).href)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const directory = await mkdtemp(join(tmpdir(), 'plugin-file-verification-'))
const socket = join(directory, 'bridge.sock'), secret = randomBytes(32).toString('hex')
let bridge
function tool(name, args) {
  return new Promise((resolveResult, reject) => {
    const req = request({ socketPath: socket, method: 'POST', path: '/internal/tools/' + name, timeout: 75_000,
      headers: { authorization: 'Bearer ' + secret, 'x-coder-pilot-context': 'a'.repeat(64),
        'x-coder-pilot-owner': 'synthetic-file-verification', 'content-type': 'application/json' } }, res => {
      const chunks = []; res.on('data', data => chunks.push(data)); res.on('error', reject)
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString())
          if (res.statusCode !== 200 || result.error) reject(new Error('文件工具失败：' + (result.error?.code ?? res.statusCode)))
          else resolveResult(result)
        } catch (error) { reject(error) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('文件工具请求超时')))
    req.on('error', reject); req.end(JSON.stringify(args))
  })
}
const cases = [
  ['synthetic.txt', 'text/plain', Buffer.from('Synthetic plugin file roundtrip.\n', 'utf8')],
  ['synthetic.png', 'image/png', Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64')],
]
const results = []
try {
  bridge = await startBridge({ socket, stateDir: join(directory, 'state'), secret, terminalConfig: { terminals: false } })
  for (const [name, type, bytes] of cases) {
    const path = join(directory, name)
    await writeFile(path, bytes, { mode: 0o600 })
    const uploaded = await tool('coder_upload_file', { path, filename: name, contentType: type })
    if (new URL(uploaded.url).origin !== 'https://dump.kidd.one' || uploaded.bytes !== bytes.length) throw new Error('上传返回的服务域名或字节数不一致')
    if (uploaded.expiresInHours !== 0.25 || !uploaded.message.includes('15 分钟后过期')) throw new Error('上传结果缺少 15 分钟有效期提示')
    if (typeof uploaded.password !== 'string' || !uploaded.password) throw new Error('上传结果缺少附件密码')
    const anonymous = await fetch(uploaded.url, { redirect: 'error', signal: AbortSignal.timeout(60_000) })
    await anonymous.body?.cancel()
    if (anonymous.status !== 404) throw new Error('无密码下载应返回 404')
    let downloadedSha256
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await fetch(uploaded.url, {
        headers: { Authorization: `Bearer ${uploaded.password}` }, redirect: 'error', signal: AbortSignal.timeout(60_000),
      })
      if (response.status !== 200) {
        await response.body?.cancel()
        throw new Error('Bearer 下载失败，HTTP ' + response.status)
      }
      const actual = Buffer.from(await response.arrayBuffer())
      downloadedSha256 = digest(actual)
      if (!bytes.equals(actual)) throw new Error('往返文件字节不一致')
    }
    results.push({ name, bytes: bytes.length, sourceSha256: digest(bytes), downloadedSha256, passed: true })
  }
  const result = { service: 'https://dump.kidd.one', passed: true, syntheticOnly: true,
    uploadThroughPluginTool: true, bearerDownloadsPerFile: 2, unauthenticatedStatus: 404,
    hostSha256: digest(await readFile(hostPath)), results }
  await mkdir(dirname(outputPath), { recursive: true })
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n')
  console.log(JSON.stringify(result))
} finally {
  await bridge?.stop()
  await rm(directory, { recursive: true, force: true })
}
