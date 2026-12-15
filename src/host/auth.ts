export interface CredentialRecord { kind: string; payload: unknown }
import type { AuthState, User } from '../shared/contracts.ts'
import { CoderApi, normalizeToken, normalizeUrl } from './coder-api.ts'
import { AppError, record, publicError } from './errors.ts'
export interface CredentialStore { read(): Promise<CredentialRecord | undefined>; write(url: string, token: string): Promise<void>; delete(): Promise<void> }
export interface Login { api: CoderApi; user: User; remembered: boolean; generation: number; signal: AbortSignal }
export class Auth {
  private current?: Login
  private generation = 0
  private controller = new AbortController()
  private serial: Promise<unknown> = Promise.resolve()
  private restoreError?: string
  readonly ready: Promise<void>
  private listeners = new Set<() => void>()
  constructor(private store: CredentialStore, private options: { directory: string; terminals: boolean }, private makeApi = (url: string, token: string) => new CoderApi(url, token)) {
    this.ready = this.restore()
  }
  onReset(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  state(): AuthState { return { authenticated: !!this.current, ...(this.current ? { url: this.current.api.url, user: this.current.user, remembered: this.current.remembered } : {}), restoreError: this.restoreError, directory: this.options.directory, terminals: this.options.terminals } }
  require(): Login { if (!this.current) throw new AppError('login_required', '请先登录 Coder。', 401); return this.current }
  assert(login: Login): void { if (this.current !== login || login.signal.aborted) throw new AppError('stale_login', '登录状态已改变，请重新操作。', 409) }
  private reset(): number {
    this.current = undefined; this.restoreError = undefined
    ++this.generation; for (const listener of this.listeners) listener()
    this.controller.abort(); this.controller = new AbortController()
    return this.generation
  }
  private commit<T>(action: () => Promise<T>): Promise<T> {
    const task = this.serial.then(action); this.serial = task.catch(() => {}); return task
  }
  private async restore(): Promise<void> {
    const generation = this.generation
    try {
      const saved = await this.store.read()
      if (generation !== this.generation || !saved || saved.kind !== 'grant') return
      const payload = record(saved.payload)
      const api = this.makeApi(normalizeUrl(payload.url), normalizeToken(payload.token))
      const user = await api.user(this.controller.signal)
      if (generation === this.generation) this.current = { api, user, remembered: true, generation, signal: this.controller.signal }
    } catch (error) { if (generation === this.generation) this.restoreError = `无法恢复登录：${publicError(error).message}` }
  }
  async login(urlInput: unknown, tokenInput: unknown, remember: boolean): Promise<AuthState> {
    const url = normalizeUrl(urlInput); const token = normalizeToken(tokenInput)
    const generation = this.reset(); const signal = this.controller.signal
    const api = this.makeApi(url, token); const user = await api.user(signal)
    await this.commit(async () => {
      if (generation !== this.generation) throw new AppError('stale_login', '此次登录已被后续操作取消。', 409)
      if (remember) await this.store.write(url, token); else await this.store.delete()
      if (generation !== this.generation) return
      this.current = { api, user, remembered: remember, generation, signal }
    })
    if (generation !== this.generation) throw new AppError('stale_login', '此次登录已被后续操作取消。', 409)
    return this.state()
  }
  async logout(): Promise<AuthState> { this.reset(); await this.commit(() => this.store.delete()); return this.state() }
  dispose(): void { this.reset(); this.listeners.clear() }
}
