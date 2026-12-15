import { constants } from 'node:fs'
import { chmod, lstat, mkdir, open, rename, unlink } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { CredentialRecord, CredentialStore } from './auth.ts'

/** 存储路径只由可信状态目录和固定格式的身份摘要构造。 */
export class FileCredentialStore implements CredentialStore {
  private directory: string
  private file: string
  constructor(stateDir: string, context: string) {
    if (!/^(?:[a-f0-9]{32}|[a-f0-9]{64})$/.test(context)) throw new Error('Invalid context')
    this.directory = join(stateDir, context)
    this.file = join(this.directory, 'credential.json')
  }
  private async prepare(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 })
    const info = await lstat(this.directory)
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Invalid credential directory')
    await chmod(this.directory, 0o700)
  }
  async read(): Promise<CredentialRecord | undefined> {
    try {
      await this.prepare()
      const file = await open(this.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const info = await file.stat()
        if (!info.isFile() || info.size > 32 * 1024) throw new Error('Invalid credential file')
        await file.chmod(0o600)
        return JSON.parse(await file.readFile('utf8')) as CredentialRecord
      } finally { await file.close() }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }
  async write(url: string, token: string): Promise<void> {
    await this.prepare()
    const temporary = join(this.directory, `.credential-${randomUUID()}.tmp`)
    try {
      const file = await open(temporary, 'wx', 0o600)
      try { await file.writeFile(JSON.stringify({ kind: 'grant', payload: { url, token } })); await file.sync() } finally { await file.close() }
      await rename(temporary, this.file)
    } finally { await unlink(temporary).catch(() => {}) }
  }
  async delete(): Promise<void> {
    try { await unlink(this.file) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  }
}
