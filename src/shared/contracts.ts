export type Slot = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
export const SLOTS: readonly Slot[] = [1, 2, 3, 4, 5, 6, 7, 8, 9]
export interface User { id: string; username: string; name: string }
export interface Agent { id: string; name: string; status: string; os: string; arch: string; directory: string; expandedDirectory: string; lifecycle: string }
export interface Workspace {
  id: string; name: string; owner: string; template: string; status: string; healthy: boolean
  build: number; updatedAt: string; agents: Agent[]; outdated?: boolean
}
export type WorkspaceAction = 'start' | 'stop' | 'update'
export interface WorkspaceOperation {
  action: WorkspaceAction; phase: 'preparing' | 'stopping' | 'starting' | 'completed' | 'failed'
  workspace?: Workspace; build?: number; error?: string
}
export interface AuthState { authenticated: boolean; url?: string; user?: User; remembered?: boolean; restoreError?: string; terminals: boolean; directory: string; terminalTransport?: 'snapshot' | 'sse' }
export interface WorkspacePage { workspaces: Workspace[]; count: number; limit: number; offset: number }
export interface Session { slot: Slot; exists: boolean; title: string; paneTitle: string; command: string; attached: number; preview?: string; previewError?: string; directory?: string; activityAt?: number }
export interface SessionPreview { slot: Slot; text: string; directory: string; activityAt?: number; error?: string }
export interface Target { workspaceId: string; agentId: string; slot: Slot }
export interface ControlState { hermesAllowed: boolean }
export interface TerminalHandle { id: string; writable: boolean; target: Target }
export interface TerminalSnapshot { text: string; ansiText?: string; cursor: string; connected: boolean; writable: boolean; message?: string; ended?: boolean; cols: number; rows: number; cursorX: number; cursorY: number }
export interface SessionStopResult { delivery: 'not_sent' | 'sent' | 'unknown'; sessionState: 'stopped' | 'running' | 'unknown'; message: string; code?: string }
export type TerminalFrame = { type: 'output'; data: string } | { type: 'state'; connected: boolean; writable: boolean; message?: string; control?: ControlState } | { type: 'reset' } | { type: 'heartbeat' } | { type: 'end'; message: string }
export interface TerminalAction { id: string; seq: number; action: 'input' | 'resize'; data?: string; cols?: number; rows?: number }
export interface ApiErrorBody { error: { code: string; message: string } }
export const ROUTES = {
  state: '/api/plugins/coder-pilot/state', login: '/api/plugins/coder-pilot/login', logout: '/api/plugins/coder-pilot/logout',
  workspaces: '/api/plugins/coder-pilot/workspaces', workspace: '/api/plugins/coder-pilot/workspace', workspaceAction: '/api/plugins/coder-pilot/workspace/action', workspaceOperation: '/api/plugins/coder-pilot/workspace/operation', sessions: '/api/plugins/coder-pilot/sessions', previews: '/api/plugins/coder-pilot/previews',
  open: '/api/plugins/coder-pilot/terminal/open', stream: '/api/plugins/coder-pilot/terminal/stream', terminalState: '/api/plugins/coder-pilot/terminal/state', action: '/api/plugins/coder-pilot/terminal/action', close: '/api/plugins/coder-pilot/terminal/close', stop: '/api/plugins/coder-pilot/terminal/stop',
} as const
