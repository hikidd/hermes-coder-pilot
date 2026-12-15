import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import { api, errorMessage } from './api.ts'
import { requestPool } from './request-pool.ts'
import { EMPTY_SESSION_SNAPSHOT, SessionStore } from './session-store.ts'
import { usePanelMemory } from './panel-state.tsx'
const Context = createContext<SessionStore | undefined>(undefined)
export function SessionSnapshots({ children }: { children: ReactNode }) {
  const memory = usePanelMemory()
  const [store] = useState(() => {
    if (memory.sessions) return memory.sessions
    const runMetadata = requestPool(3), runPreview = requestPool(3)
    const metadata = new Map<string, { sessions: Awaited<ReturnType<typeof api.sessions>>; updatedAt: number }>()
    return memory.sessions = new SessionStore(async (workspaceId, agentId, fresh, signal, publishMetadata) => {
      const key = JSON.stringify([workspaceId, agentId]), cached = metadata.get(key)
      const sessions = !fresh && cached && Date.now() - cached.updatedAt < 600_000 ? cached.sessions : await runMetadata(signal, () => api.sessions(workspaceId, agentId, fresh, signal))
      if (signal.aborted) throw signal.reason
      if (sessions !== cached?.sessions) metadata.set(key, { sessions, updatedAt: Date.now() })
      if (!sessions.some(session => session.exists)) return sessions
      publishMetadata(sessions)
      try {
        const previews = await runPreview(signal, () => api.previews(workspaceId, agentId, fresh, signal))
        return sessions.map(session => { const preview = previews.find(value => value.slot === session.slot); return preview ? { ...session, preview: preview.text, previewError: preview.error, directory: preview.directory, activityAt: preview.activityAt } : session })
      } catch (error) { return sessions.map(session => session.exists ? { ...session, previewError: errorMessage(error) } : session) }
    }, () => !document.hidden)
  })
  useEffect(() => {
    const resume = () => store.resume(); document.addEventListener('visibilitychange', resume)
    return () => { document.removeEventListener('visibilitychange', resume); store.suspend() }
  }, [store])
  return <Context.Provider value={store}>{children}</Context.Provider>
}
export function useSessionSnapshot(workspaceId: string, agentId: string, enabled: boolean, revision?: number | string) {
  const store = useContext(Context)
  if (!store) throw new Error('Session snapshots provider is missing')
  const subscribe = useCallback((listener: () => void) => enabled ? store.subscribe(workspaceId, agentId, listener, revision) : () => {}, [store, workspaceId, agentId, enabled, revision])
  const snapshot = useCallback(() => enabled ? store.snapshot(workspaceId, agentId) : EMPTY_SESSION_SNAPSHOT, [store, workspaceId, agentId, enabled])
  const value = useSyncExternalStore(subscribe, snapshot)
  const refresh = useCallback(() => enabled ? store.refresh(workspaceId, agentId, true) : Promise.resolve(), [store, workspaceId, agentId, enabled])
  return { ...value, refresh }
}
