declare module '@hermes/plugin-sdk' {
  import type { ReactNode } from 'react'

  interface PluginContribution {
    id: string
    area: string
    title?: string
    order?: number
    render?: () => ReactNode
    data?: unknown
  }
  interface PluginRestOptions { method?: string; body?: unknown; timeoutMs?: number }
  interface PluginContext {
    register: (contribution: PluginContribution) => () => void
    registerMany: (contributions: PluginContribution[]) => () => void
    rest: <T>(path: string, options?: PluginRestOptions) => Promise<T>
    os?: { openExternal?: (url: string) => Promise<boolean> }
    onDispose: (cleanup: () => void) => void
  }
  export interface HermesPlugin { id: string; name?: string; defaultEnabled?: boolean; register: (ctx: PluginContext) => void }
  export const ROUTES_AREA: string
  export const SIDEBAR_NAV_AREA: string
  export const host: { state: { profile: { get(): string; subscribe(listener: (value: string) => void): () => void } } }
  export function useValue<T>(store: { get(): T; subscribe(listener: (value: T) => void): () => void }): T
  export function useTheme(): { renderedMode: 'light' | 'dark' }
}
