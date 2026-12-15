import type { Session } from '../shared/contracts.ts'
export interface SessionSnapshot { sessions?: Session[]; error?: string; loading: boolean; updatedAt?: number }
export type SessionLoader = (workspaceId: string, agentId: string, fresh: boolean, signal: AbortSignal, publishMetadata: (sessions: Session[]) => void) => Promise<Session[]>
const EMPTY: SessionSnapshot = Object.freeze({ loading: false })
function retainPreviews(sessions: Session[], previous: Session[] | undefined, pending: boolean): Session[] {
  if (!previous || !sessions.some(session => session.exists && (pending || session.previewError))) return sessions
  return sessions.map(session => {
    if (!session.exists || (!pending && !session.previewError)) return session
    const old = previous.find(value => value.exists && value.slot === session.slot)
    return old?.preview === undefined ? session : { ...session, preview: old.preview, directory: old.directory, activityAt: old.activityAt }
  })
}
interface Entry {
  workspaceId: string; agentId: string; snapshot: SessionSnapshot; listeners: Set<() => void>
  revision?: number | string; pending?: Promise<void>; controller?: AbortController; timer?: ReturnType<typeof setInterval>
}
/** One metadata snapshot/request/poll per target, scoped to one authenticated panel. */
export class SessionStore {
  private entries = new Map<string, Entry>()
  private autoRefresh = true
  private poll(entry: Entry): void {
    if (this.autoRefresh && entry.listeners.size && !entry.timer) entry.timer = setInterval(() => {
      if (this.visible()) void this.refresh(entry.workspaceId, entry.agentId)
    }, 30_000)
  }
  setAutoRefresh(enabled: boolean): void {
    this.autoRefresh = enabled
    for (const entry of this.entries.values()) {
      if (enabled) this.poll(entry)
      else { clearInterval(entry.timer); entry.timer = undefined }
    }
  }
  suspend(): void {
    for (const entry of this.entries.values()) {
      clearInterval(entry.timer); entry.timer = undefined
      entry.controller?.abort(); entry.controller = undefined; entry.pending = undefined
      if (entry.snapshot.loading) entry.snapshot = { ...entry.snapshot, loading: false }
    }
  }
  constructor(private load: SessionLoader, private visible = () => true, private now = Date.now) {}
  private entry(workspaceId: string, agentId: string): Entry {
    const key = JSON.stringify([workspaceId, agentId])
    let entry = this.entries.get(key)
    if (!entry) {
      // Never evict a watched or in-flight target.
      if (this.entries.size >= 64) for (const [id, candidate] of this.entries) {
        if (!candidate.listeners.size && !candidate.pending) { this.entries.delete(id); break }
      }
      entry = { workspaceId, agentId, snapshot: EMPTY, listeners: new Set() }; this.entries.set(key, entry)
    }
    return entry
  }
  snapshot(workspaceId: string, agentId: string): SessionSnapshot { return this.entry(workspaceId, agentId).snapshot }
  subscribe(workspaceId: string, agentId: string, listener: () => void, revision?: number | string): () => void {
    const entry = this.entry(workspaceId, agentId); entry.listeners.add(listener)
    this.poll(entry)
    const changed = revision !== undefined && entry.revision !== undefined && revision !== entry.revision
    if (revision !== undefined) entry.revision = revision
    if (this.visible() && (changed || !entry.snapshot.sessions && !entry.snapshot.error || this.autoRefresh && (entry.snapshot.updatedAt === undefined || this.now() - entry.snapshot.updatedAt >= 30_000))) void this.refresh(workspaceId, agentId, changed)
    return () => { entry.listeners.delete(listener); if (!entry.listeners.size) { clearInterval(entry.timer); entry.timer = undefined } }
  }
  refresh(workspaceId: string, agentId: string, fresh = false): Promise<void> {
    const entry = this.entry(workspaceId, agentId)
    if (entry.pending) return fresh ? entry.pending.then(() => this.refresh(workspaceId, agentId, true)) : entry.pending
    if (!fresh && !entry.snapshot.error && entry.snapshot.updatedAt !== undefined && this.now() - entry.snapshot.updatedAt < 5000) return Promise.resolve()
    const key = JSON.stringify([workspaceId, agentId]), controller = new AbortController()
    const current = () => !controller.signal.aborted && this.entries.get(key) === entry
    const publishMetadata = (sessions: Session[]) => {
      if (!current()) return
      entry.snapshot = { sessions: retainPreviews(sessions, entry.snapshot.sessions, true), loading: true, updatedAt: this.now() }
      for (const listener of entry.listeners) listener()
    }
    entry.controller = controller; entry.snapshot = { ...entry.snapshot, loading: true }
    entry.pending = Promise.resolve().then(() => this.load(workspaceId, agentId, fresh, controller.signal, publishMetadata)).then(sessions => {
      if (current()) entry.snapshot = { sessions: retainPreviews(sessions, entry.snapshot.sessions, false), loading: false, updatedAt: this.now() }
    }, error => {
      if (current()) entry.snapshot = { ...entry.snapshot, loading: false, error: error instanceof Error ? error.message : '会话读取失败，请重试。' }
    }).finally(() => {
      if (current()) { entry.pending = undefined; entry.controller = undefined; for (const listener of entry.listeners) listener() }
    })
    for (const listener of entry.listeners) listener()
    return entry.pending
  }
  resume(): void { if (this.autoRefresh && this.visible()) for (const entry of this.entries.values()) if (entry.listeners.size && (entry.snapshot.updatedAt === undefined || this.now() - entry.snapshot.updatedAt >= 30_000)) void this.refresh(entry.workspaceId, entry.agentId) }
  clear(): void {
    for (const entry of this.entries.values()) { clearInterval(entry.timer); entry.controller?.abort() }
    this.entries.clear()
  }
}
export const EMPTY_SESSION_SNAPSHOT = EMPTY
