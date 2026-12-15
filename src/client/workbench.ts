import type { Agent, Workspace } from '../shared/contracts.ts'

export interface AttentionItem { id: string; workspace: Workspace; title: string; description: string; kind: 'failure' | 'health' | 'agent' }

// These are environment facts, never inferred task/approval states.
export function workspaceAttention(workspaces: Workspace[]): AttentionItem[] {
  return workspaces.flatMap<AttentionItem>(workspace => {
    if (workspace.status === 'failed') return [{ id: workspace.id, workspace, kind: 'failure' as const, title: '工作区构建失败，需要检查', description: 'Coder 返回构建失败。查看工作区详情，核对构建与 Agent 状态；不会自动重建。' }]
    if (workspace.status !== 'running') return []
    if (!workspace.healthy) return [{ id: workspace.id, workspace, kind: 'health' as const, title: '工作区健康信息需要核对', description: 'Coder 未报告健康状态。查看详情检查环境，不将其当作任务失败或等待批准。' }]
    if (!workspace.agents.some(agent => agent.status === 'connected')) return [{ id: workspace.id, workspace, kind: 'agent' as const, title: '环境已运行，Agent 尚未连接', description: workspace.agents.length ? '当前没有已连接的 Agent，暂时无法读取或打开会话。' : '当前构建没有可用的 Agent，暂时无法读取会话。' }]
    return []
  })
}
export function previewAgent(workspace: Workspace): Agent | undefined {
  // Multi-agent targets must always be selected explicitly in details.
  return workspace.status === 'running' && workspace.agents.length === 1 && workspace.agents[0]?.status === 'connected' && workspace.agents[0]?.os === 'linux' ? workspace.agents[0] : undefined
}
export function orderedWorkspaces(workspaces: Workspace[]): Workspace[] {
  const rank = (value: Workspace) => value.status === 'running' ? 0 : ['starting', 'pending'].includes(value.status) ? 1 : value.status === 'failed' ? 2 : 3
  return [...workspaces].sort((a, b) => rank(a) - rank(b))
}
