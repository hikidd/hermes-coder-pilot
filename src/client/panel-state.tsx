import { createContext, useCallback, useContext, useState, type Dispatch, type SetStateAction } from 'react'
import type { SessionStore } from './session-store.ts'

export interface PanelMemory { values: Record<string, unknown>; scrollTop: number; sessions?: SessionStore }
const memories = new Map<string, PanelMemory>()
export function panelMemory(identity: string): PanelMemory {
  let memory = memories.get(identity)
  if (!memory) {
    if (memories.size >= 4) { const first = memories.keys().next().value!; forgetPanel(first) }
    memory = { values: {}, scrollTop: 0 }; memories.set(identity, memory)
  }
  return memory
}
export function forgetPanel(identity: string): void { memories.get(identity)?.sessions?.clear(); memories.delete(identity) }
export const PanelMemoryContext = createContext<PanelMemory | undefined>(undefined)
export function usePanelMemory(): PanelMemory {
  const memory = useContext(PanelMemoryContext)
  if (!memory) throw new Error('Panel memory provider is missing')
  return memory
}
export function usePanelState<T>(key: string, initial: T): [T, Dispatch<SetStateAction<T>>] {
  const memory = usePanelMemory()
  const [value, setValue] = useState<T>(() => key in memory.values ? memory.values[key] as T : initial)
  const update = useCallback<Dispatch<SetStateAction<T>>>(action => setValue(previous => {
    const next = typeof action === 'function' ? (action as (value: T) => T)(previous) : action
    memory.values[key] = next; return next
  }), [memory, key])
  return [value, update]
}
