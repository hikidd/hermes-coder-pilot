import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { downloadFile, uploadFile, FILE_LIMIT } from '../src/host/file-transfer.ts'

const signal = () => new AbortController().signal
const url = 'https://dump.kidd.one/example'
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected

test('上传使用 protected 和 expire: 15min，解析两行响应并拒绝重定向或跨源 URL', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-upload-test-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'hello.txt'); await writeFile(path, 'hello')
  const request: typeof fetch = async (input, init) => {
    assert.equal(input, 'https://dump.kidd.one/'); assert.equal(init?.method, 'POST'); assert.equal(init?.redirect, 'error')
    assert.deepEqual([...new Headers(init?.headers)], [['expire', '15min']])
    const form = init?.body as FormData
    assert.deepEqual([...form.keys()], ['protected'])
    const file = form.get('protected') as File
    assert.equal(file.name, 'original.txt'); assert.equal(file.type, 'text/plain'); assert.equal(await file.text(), 'hello')
    return new Response(`${url}\r\nPassword: synthetic-password\r\n`)
  }
  assert.deepEqual(await uploadFile(path, 'original.txt', 'text/plain', signal(), request), {
    filename: 'original.txt', bytes: 5, url, password: 'synthetic-password', expiresInHours: 0.25,
    message: '上传成功，下载链接将在 15 分钟后过期。',
  })
  await assert.rejects(uploadFile(path, undefined, undefined, signal(), async () => new Response('private response', { status: 302 })), code('transfer_failed'))
  for (const returnedUrl of ['https://evil.example/', 'https://img.kidd.one/old.txt', 'https://dump.kidd.one.evil/file', 'https://dump.kidd.one@evil.example/file']) {
    await assert.rejects(uploadFile(path, undefined, undefined, signal(), async () => new Response(`${returnedUrl}\nPassword: synthetic-password`)), code('invalid_file_url'))
  }
})

test('上传响应缺少 Password 行或密码为空时保留 URL 并提示无法确认保护', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-upload-test-')); t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'hello.txt'); await writeFile(path, 'hello')
  for (const body of [`${url}\n`, `${url}\nPassword:  \n`]) {
    const uploaded = await uploadFile(path, undefined, undefined, signal(), async () => new Response(body))
    assert.equal(uploaded.url, url)
    assert.equal(uploaded.password, null)
    assert.match(uploaded.message, /未返回密码，无法确认附件受密码保护/)
  }
})

test('旧上传 key 未设置、已设置或无效时，请求和结果均相同', async t => {
  const previous = process.env.HERMES_CODER_UPLOAD_KEY
  t.after(() => {
    if (previous === undefined) delete process.env.HERMES_CODER_UPLOAD_KEY
    else process.env.HERMES_CODER_UPLOAD_KEY = previous
  })
  const dir = await mkdtemp(join(tmpdir(), 'hermes-upload-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'hello.txt')
  await writeFile(path, 'hello')
  let calls = 0
  const request: typeof fetch = async (input, init) => {
    calls++
    assert.equal(input, 'https://dump.kidd.one/')
    assert.equal(init?.method, 'POST')
    assert.deepEqual([...new Headers(init?.headers)], [['expire', '15min']])
    const file = (init?.body as FormData).get('protected') as File
    assert.equal(file.name, 'hello.txt'); assert.equal(file.type, 'application/octet-stream')
    assert.equal(await file.text(), 'hello')
    return new Response(`${url}\nPassword: synthetic-password\n`)
  }
  delete process.env.HERMES_CODER_UPLOAD_KEY
  const expected = await uploadFile(path, undefined, undefined, signal(), request)
  for (const value of ['synthetic-legacy-key', '', 'invalid\nkey']) {
    process.env.HERMES_CODER_UPLOAD_KEY = value
    assert.deepEqual(await uploadFile(path, undefined, undefined, signal(), request), expected)
  }
  assert.equal(calls, 4)
})

test('downloads without authorization into private temporary location', async t => {
  const request: typeof fetch = async (input, init) => {
    assert.equal(input, url); assert.equal(init?.method, 'GET'); assert.equal(init?.redirect, 'error'); assert.equal(new Headers(init?.headers).has('authorization'), false)
    return new Response('downloaded', { headers: { 'content-type': 'text/plain; charset=utf-8' } })
  }
  const result = await downloadFile(url, signal(), request)
  t.after(() => rm(join(result.path, '..'), { recursive: true, force: true }))
  assert.equal(await readFile(result.path, 'utf8'), 'downloaded'); assert.equal(result.bytes, 10); assert.equal(result.contentType, 'text/plain')
})

test('rejects invalid service URLs, paths, file types and oversize files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hermes-upload-test-')); t.after(() => rm(dir, { recursive: true, force: true }))
  for (const value of ['https://img.kidd.one/old.txt', 'http://dump.kidd.one/a', 'https://dump.kidd.one.evil/a', 'https://user@dump.kidd.one/a', 'https://dump.kidd.one:444/a', 'https://dump.kidd.one/#fragment', 'https://dump.kidd.one\\@evil/a']) {
    await assert.rejects(downloadFile(value, signal()), code('invalid_file_url'))
  }
  await assert.rejects(uploadFile('relative', undefined, undefined, signal()), code('invalid_file_path'))
  await assert.rejects(uploadFile(dir, undefined, undefined, signal()), code('invalid_file'))
  await symlink(dir, join(dir, 'link')); await assert.rejects(uploadFile(join(dir, 'link'), undefined, undefined, signal()), code('transfer_failed'))
  await assert.rejects(uploadFile(join(dir, 'missing'), undefined, undefined, signal()), code('transfer_failed'))
  await assert.rejects(downloadFile(url, signal(), async () => new Response('x', { headers: { 'content-length': String(FILE_LIMIT + 1) } })), code('file_too_large'))
})

test('cancelled and oversized downloads remove partial files', async () => {
  const before = new Set((await readdir(tmpdir())).filter(name => name.startsWith('coder-pilot-file-')))
  const controller = new AbortController()
  const body = new ReadableStream<Uint8Array>({ pull(stream) { stream.enqueue(new Uint8Array([1])); controller.abort() } })
  await assert.rejects(downloadFile(url, controller.signal, async () => new Response(body)), code('transfer_cancelled'))
  let calls = 0
  const large = new ReadableStream<Uint8Array>({ pull(stream) { if (calls++ < 21) stream.enqueue(new Uint8Array(1024 * 1024)); else stream.close() } })
  await assert.rejects(downloadFile(url, signal(), async () => new Response(large)), code('file_too_large'))
  const after = (await readdir(tmpdir())).filter(name => name.startsWith('coder-pilot-file-') && !before.has(name))
  assert.deepEqual(after, [])
  const already = new AbortController(); already.abort()
  await assert.rejects(downloadFile(url, already.signal), code('transfer_cancelled'))
})
