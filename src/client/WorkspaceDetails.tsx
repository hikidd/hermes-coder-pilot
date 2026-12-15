import { useEffect, useRef, useState } from 'react'
import type { Workspace, AuthState, Slot } from '../shared/contracts.ts'
import { api, errorMessage } from './api.ts'
import { Status } from './WorkspaceList.tsx'
import { useCoderTheme } from './CoderTheme.tsx'
import { SessionList } from './SessionList.tsx'
export function WorkspaceDetails({ id, auth, onClose, initialSlot, initialAgentId }: { id: string; initialSlot?: Slot; initialAgentId?: string; auth: AuthState; onClose: () => void }) {
  const { theme } = useCoderTheme()
  const dialogRef = useRef<HTMLDialogElement>(null), backdropPress = useRef(false)
  useEffect(() => { const dialog = dialogRef.current!; dialog.showModal(); return () => dialog.close() }, [])
  const [workspace, setWorkspace] = useState<Workspace>(); const [error, setError] = useState(''); const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const controller = new AbortController(); setWorkspace(undefined); setError('')
    void api.workspace(id, controller.signal).then(value => { if (!controller.signal.aborted) setWorkspace(value) }).catch(error => { if (!controller.signal.aborted) setError(errorMessage(error)) })
    return () => controller.abort()
  }, [id, refresh])
  return <dialog data-coder-theme={theme} ref={dialogRef} className="dc-root dc-details" aria-label="工作区详情" onCancel={event => { event.preventDefault(); onClose() }} onPointerDown={event => { backdropPress.current = event.target === event.currentTarget }} onClick={event => {
    const box = event.currentTarget.getBoundingClientRect()
    if (backdropPress.current && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom)) onClose()
    backdropPress.current = false
  }}><header><div><span className="dc-eyebrow">工作区详情</span><div className="dc-details-title"><h2>{workspace?.name ?? '正在读取…'}</h2>{workspace && <Status status={workspace.status}/>}</div></div><button onClick={onClose} aria-label="关闭详情" className="dc-icon-button">×</button></header>
    <div className="dc-details-body">{error && <div className="dc-error" role="alert">{error} <button onClick={() => setRefresh(value => value + 1)}>重试</button></div>}{!workspace && !error && <p role="status">正在读取详情…</p>}
    {workspace && <><dl><dt>所有者</dt><dd>{workspace.owner}</dd><dt>模板</dt><dd><span className="dc-template-badge">{workspace.template}</span></dd><dt>健康状态</dt><dd><span className={`dc-status ${workspace.healthy ? 'dc-health-healthy' : 'dc-health-warning'}`}>{workspace.healthy ? '健康' : '需要检查'}</span></dd><dt>更新时间</dt><dd>{workspace.updatedAt ? new Date(workspace.updatedAt).toLocaleString() : '未知'}</dd></dl>
      {auth.terminals && workspace.agents.map(agent => <div key={agent.id}>{workspace.agents.length > 1 && <h3>{agent.name}</h3>}<SessionList workspace={workspace} agent={agent} directory={auth.directory} initialSlot={agent.id === initialAgentId || workspace.agents.length === 1 ? initialSlot : undefined}/></div>)}
      {auth.terminals && !workspace.agents.length && <p className="dc-muted">暂无可用会话。</p>}
    </>}
    </div></dialog>
}
