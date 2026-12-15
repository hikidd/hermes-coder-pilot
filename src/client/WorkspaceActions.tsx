import { useEffect, useRef, useState } from 'react'
import type { Workspace, WorkspaceAction, WorkspaceOperation } from '../shared/contracts.ts'
import { api, errorMessage } from './api.ts'
import { useCoderTheme } from './CoderTheme.tsx'

const progress = { preparing: '正在准备…', stopping: '正在停止…', starting: '正在启动…', completed: '操作完成', failed: '操作失败' }
export function WorkspaceActions({ workspace, revision, onChanged }: { workspace: Workspace; revision: number; onChanged: (workspace: Workspace) => void }) {
  const { theme } = useCoderTheme()
  const [operation, setOperation] = useState<WorkspaceOperation>()
  const [confirm, setConfirm] = useState<WorkspaceAction>()
  const [pending, setPending] = useState(false), [error, setError] = useState(''), [watch, setWatch] = useState(0)
  const confirmation = useRef<HTMLDialogElement>(null), submitting = useRef(false), lastRevision = useRef(revision)
  const running = workspace.status === 'running', canStart = ['stopped', 'failed', 'canceled'].includes(workspace.status)
  const active = !!operation && !['completed', 'failed'].includes(operation.phase)
  const failedBuild = operation?.build ?? operation?.workspace?.build
  const recovered = operation?.action === 'stop' ? workspace.status === 'stopped' : running && workspace.agents.some(agent => agent.status === 'connected') && (operation?.action === 'start' || workspace.outdated === false)
  const operationError = operation?.phase === 'failed' && !recovered && (failedBuild === undefined || workspace.build <= failedBuild) ? operation.error : ''
  const visibleError = error || operationError
  const disabled = pending || active
  const label = (action: WorkspaceAction) => action === 'stop' ? '停止工作区' : action === 'start' ? '启动工作区' : running ? '更新并重启工作区' : '更新并启动工作区'
  useEffect(() => {
    const dialog = confirmation.current!
    if (confirm) { if (!dialog.open) dialog.showModal() }
    else if (dialog.open) dialog.close()
  }, [confirm])
  useEffect(() => {
    const controller = new AbortController(), refreshWorkspace = lastRevision.current !== revision || watch > 0
    lastRevision.current = revision
    let timer: ReturnType<typeof setTimeout>, completedAt: number | undefined, wasActive = false
    async function read() {
      try {
        const result = await api.workspaceOperation(workspace.id, controller.signal)
        if (controller.signal.aborted) return
        setOperation(result.operation); setError('')
        if (!result.operation) return
        if (['completed', 'failed'].includes(result.operation.phase)) {
          if (!refreshWorkspace && !wasActive) return
          const current = await api.workspace(workspace.id, controller.signal)
          if (controller.signal.aborted) return
          onChanged(current)
          completedAt ??= Date.now()
          const settling = ['pending', 'starting', 'stopping', 'canceling'].includes(current.status) || current.status === 'running' && !current.agents.some(agent => agent.status === 'connected')
          if (settling && Date.now() - completedAt < 120_000) timer = setTimeout(() => void read(), 2000)
        } else {
          wasActive = true
          if (result.operation.workspace) onChanged(result.operation.workspace)
          timer = setTimeout(() => void read(), 1500)
        }
      } catch (error) {
        if (!controller.signal.aborted) { setError(errorMessage(error)); timer = setTimeout(() => void read(), 5000) }
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [workspace.id, revision, watch, onChanged])
  async function execute(action: WorkspaceAction) {
    if (submitting.current || disabled) return
    submitting.current = true; setPending(true); setError(''); setConfirm(undefined)
    try { const result = await api.workspaceAction(workspace.id, action); setOperation(result.operation) }
    catch (error) { setError(errorMessage(error)) }
    finally { submitting.current = false; setPending(false); setWatch(value => value + 1) }
  }
  return <div className="dc-workspace-actions">
    <div className="dc-workspace-action-buttons">
      {running && <button className="dc-workspace-stop" disabled={disabled} onClick={() => setConfirm('stop')}>停止</button>}
      {canStart && <button className="dc-session-start" disabled={disabled} onClick={() => void execute('start')}>启动</button>}
      {workspace.outdated && (running || canStart) && <button className="dc-primary" disabled={disabled} onClick={() => setConfirm('update')}>{running ? '更新并重启' : '更新并启动'}</button>}
      {(pending || active) && <span className="dc-small dc-muted" role="status">{pending ? '正在提交…' : progress[operation!.phase]}</span>}
    </div>
    {visibleError && <p className="dc-workspace-action-error" role="alert">{visibleError}</p>}
    <dialog data-coder-theme={theme} ref={confirmation} className="dc-root dc-confirm" aria-label={confirm ? label(confirm) : '工作区操作确认'} onCancel={event => { event.preventDefault(); setConfirm(undefined) }}>
      <h2>{confirm && label(confirm)}？</h2>
      <p><strong>{workspace.owner}/{workspace.name}</strong></p>
      <p>{confirm === 'stop' ? '停止后，当前终端连接和运行中的任务将中断。' : running ? '将停止工作区，再使用模板的最新启用版本启动。当前终端连接和运行中的任务将中断。' : '将使用模板的最新启用版本启动工作区。'}</p>
      <div className="dc-confirm-actions"><button onClick={() => setConfirm(undefined)}>取消</button><button className="dc-primary" disabled={disabled} onClick={() => { if (confirm) void execute(confirm) }}>确认{confirm === 'stop' ? '停止' : '更新'}</button></div>
    </dialog>
  </div>
}
