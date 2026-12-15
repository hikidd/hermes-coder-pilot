import { useEffect } from 'react'
import { SLOTS, type Slot, type Workspace } from '../shared/contracts.ts'
import { useSessionSnapshot } from './SessionSnapshots.tsx'
import { SessionTitle } from './SessionTitle.tsx'
import { sessionTitle } from './session-title.ts'
import { previewAgent } from './workbench.ts'
import { WorkbenchIcon as Icon } from './WorkbenchIcon.tsx'
import { WorkspaceActions } from './WorkspaceActions.tsx'
export const statuses: Record<string, string> = { running: '运行中', stopped: '已停止', starting: '启动中', stopping: '停止中', pending: '排队中', failed: '失败', canceling: '取消中', canceled: '已取消', deleting: '删除中', deleted: '已删除' }
export function Status({ status }: { status: string }) { return <span className={`dc-status dc-status-${status}`}>{statuses[status] ?? status ?? '未知'}</span> }
export type OpenWorkspace = (id: string, slot?: Slot, agentId?: string) => void
export interface PreviewIssue { workspace: Workspace; message: string }
interface RowProps { workspace: Workspace; selected?: string; onDetails: OpenWorkspace; terminals: boolean; revision: number; onChanged: (workspace: Workspace) => void; onIssue: (id: string, issue?: PreviewIssue) => void; onFetched: (at: number) => void }
function WorkspaceRow({ workspace, selected, onDetails, terminals, revision, onChanged, onIssue, onFetched }: RowProps) {
  const agent = previewAgent(workspace)
  const current = useSessionSnapshot(workspace.id, agent?.id ?? '', terminals && !!agent, `${revision}:${workspace.build}`)
  useEffect(() => {
    onIssue(workspace.id, current.error ? { workspace, message: current.error } : undefined)
    return () => onIssue(workspace.id)
  }, [workspace, current.error, onIssue])
  useEffect(() => { if (current.updatedAt !== undefined) onFetched(current.updatedAt) }, [current.updatedAt, onFetched])
  const sessions = current.sessions
  const existing = SLOTS.flatMap(slot => sessions?.find(session => session.slot === slot && session.exists) ?? [])
  const available = workspace.status === 'running'
  const context = !terminals ? '此版本未启用终端' : !available ? '环境未运行，会话状态未知' : workspace.agents.length > 1 ? '多 Agent · 进入详情选择目标' : workspace.agents.length === 1 && workspace.agents[0]?.os !== 'linux' ? '当前平台不支持 Linux tmux 会话' : !agent ? 'Agent 未连接，暂时无法读取' : current.error && !sessions ? '会话暂时无法读取' : sessions ? '暂无已启动会话' : '正在读取会话…'
  return <article className={`dc-workspace ${selected === workspace.id ? 'dc-selected' : ''}`}>
    <div className="dc-ws-identity">
      <button className="dc-workspace-trigger" aria-label={`查看 ${workspace.name} 详情`} onClick={() => onDetails(workspace.id)}><h3>{workspace.name}</h3><Icon name="arrow"/></button>
      <div className="dc-ws-owner"><span>{workspace.owner}</span><span className="dc-template-badge" title={workspace.template}>{workspace.template}</span></div>
      <p className="dc-ws-agent"><Status status={workspace.status}/><span>{selected === workspace.id ? '当前目标' : agent ? 'Agent 已连接' : available ? 'Agent 连接待检查' : '环境未就绪'}</span></p>
      <WorkspaceActions workspace={workspace} revision={revision} onChanged={onChanged}/>
    </div>
    <div className="dc-ws-task">
      {existing.length > 0 ? <ul className="dc-ws-session-list" aria-label={`${workspace.name} 已启动的会话`}>{existing.map(session => <li key={session.slot}>
        <button className="dc-session-preview" aria-label={`打开 ${workspace.name} cc${session.slot}：${sessionTitle(session).text}`} onClick={() => onDetails(workspace.id, session.slot, agent?.id)}><span className="dc-session-preview-slot">cc{session.slot}</span><SessionTitle session={session}/></button>
      </li>)}</ul> : <p className="dc-ws-context">{context}</p>}
      {current.error && sessions && <p className="dc-ws-stale">更新失败，暂显示上次成功读取的会话</p>}
    </div>
    {terminals && <div className="dc-ws-slots" aria-label={`${workspace.name} 的会话槽位`}>{SLOTS.map(slot => {
      const session = sessions?.find(value => value.slot === slot)
      const state = session ? session.exists ? 'exists' : 'unstarted' : 'unknown'
      const label = session ? session.exists ? '已存在' : '未启动' : '状态未知'
      return <button key={slot} className={`dc-ws-slot dc-slot-${state}`} aria-label={`${workspace.name} cc${slot} ${label}`} title={`cc${slot} · ${session?.exists ? sessionTitle(session).text : label}`} onClick={() => onDetails(workspace.id, slot, agent?.id)}><span aria-hidden="true">{state === 'exists' ? '●' : state === 'unstarted' ? '—' : '?'}</span>cc{slot}</button>
    })}</div>}
  </article>
}
export function WorkspaceList({ workspaces, selected, onDetails, terminals, revision, onChanged, onIssue, onFetched }: { workspaces: Workspace[]; selected?: string; onDetails: OpenWorkspace; terminals: boolean; revision: number; onChanged: RowProps['onChanged']; onIssue: RowProps['onIssue']; onFetched: RowProps['onFetched'] }) {
  return <div className="dc-workspaces">{workspaces.map(workspace => <WorkspaceRow key={workspace.id} workspace={workspace} selected={selected} onDetails={onDetails} terminals={terminals} revision={revision} onChanged={onChanged} onIssue={onIssue} onFetched={onFetched}/>)}</div>
}
