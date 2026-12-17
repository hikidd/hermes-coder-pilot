import { useEffect, useRef, useState } from 'react'
import { SLOTS, type Agent, type Session, type Slot, type Workspace } from '../shared/contracts.ts'
import { useSessionSnapshot } from './SessionSnapshots.tsx'
import { useCoderTheme } from './CoderTheme.tsx'
import { SessionTitle } from './SessionTitle.tsx'
import { TerminalDialog } from './TerminalDialog.tsx'
export function SessionList({ workspace, agent, directory, initialSlot }: { workspace: Workspace; agent: Agent; directory: string; initialSlot?: Slot }) {
  const { theme } = useCoderTheme()
  const [opened, setOpened] = useState<{ session: Session; readonly: boolean; start: boolean }>(); const [startSession, setStartSession] = useState<Session>()
  const confirmation = useRef<HTMLDialogElement>(null)
  const initialOpened = useRef(false)
  const available = workspace.status === 'running' && agent.status === 'connected'
  const { sessions, error, refresh } = useSessionSnapshot(workspace.id, agent.id, available)
  useEffect(() => {
    if (initialOpened.current || !available || !sessions || !initialSlot) return
    const session = sessions.find(value => value.slot === initialSlot)
    if (!session) return
    initialOpened.current = true
    if (session.exists) setOpened({ session, readonly: false, start: false })
    else setStartSession(session)
  }, [sessions, available, initialSlot])
  useEffect(() => { if (startSession) confirmation.current?.showModal(); else confirmation.current?.close() }, [startSession])
  return <section className="dc-sessions"><div className="dc-section-heading"><h3>Claude Code 会话</h3></div><p className="dc-small dc-muted">固定 {SLOTS.length} 个槽位 · 已存在会话可直接打开控制台</p>
    {!available && <p className="dc-warning">工作区或 Agent 未在线，无法读取会话。</p>}{error && <p role="alert" className="dc-error">{error}{sessions ? '（暂显示上次成功读取的元数据）' : ''}</p>}
    <div className="dc-session-list">{SLOTS.map(slot => {
      const session = sessions?.find(value => value.slot === slot)
      return <div className="dc-session" key={slot}><div className="dc-slot">cc{slot}</div><div className="dc-session-info"><strong>{session?.exists ? <SessionTitle session={session}/> : session ? '未启动' : error ? '无法读取' : available ? '正在读取…' : '不可用'}</strong><span className="dc-small dc-muted">{session?.exists ? `${session.command || '未知进程'} · ${session.attached} 个 attachment（不代表全局独占）` : '不会自动创建或启动'}</span></div>{session && available && <div className="dc-session-actions">{session.exists ? <button className="dc-primary" onClick={() => setOpened({ session, readonly: false, start: false })}>打开终端</button> : <button className="dc-session-start" onClick={() => setStartSession(session)}>启动并打开</button>}</div>}</div>
    })}</div>
    {opened && <TerminalDialog {...opened} workspace={workspace} agent={agent} onClose={() => { setOpened(undefined); void refresh() }}/>}
    <dialog data-coder-theme={theme} ref={confirmation} className="dc-root dc-confirm" onCancel={event => { event.stopPropagation(); setStartSession(undefined) }}><h2>启动 cc{startSession?.slot}？</h2><p>将调用此 Agent 的现有 cc{startSession?.slot} 启动器。若它会调用 Claude，可能产生模型费用。</p><dl><dt>工作区</dt><dd>{workspace.owner}/{workspace.name}</dd><dt>Agent</dt><dd>{agent.name}</dd><dt>新会话目录</dt><dd><code>{directory}</code></dd></dl><div className="dc-confirm-actions"><button onClick={() => setStartSession(undefined)}>取消</button><button className="dc-primary" onClick={() => { if (startSession) setOpened({ session: startSession, readonly: false, start: true }); setStartSession(undefined) }}>确认启动</button></div></dialog>
  </section>
}
