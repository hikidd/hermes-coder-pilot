import { useCallback, useEffect, useMemo, type ReactNode } from 'react'
import { usePanelState } from './panel-state.tsx'
import type { Agent, Session, Workspace } from '../shared/contracts.ts'
import { useSessionSnapshot } from './SessionSnapshots.tsx'
import { compareSessionPriority, sessionTitle, type SessionTitleMark } from './session-title.ts'
import { TerminalDialog } from './TerminalDialog.tsx'
import { WorkspaceList, statuses, type OpenWorkspace, type PreviewIssue } from './WorkspaceList.tsx'
import { WorkbenchIcon as Icon } from './WorkbenchIcon.tsx'
import { WorkspaceFolder } from './WorkspaceFolder.tsx'
import { workspaceAttention } from './workbench.ts'
import type { SessionSnapshot } from './session-store.ts'

interface CardTarget { key: string; workspace: Workspace; agent: Agent; session: Session; stale?: boolean; previewPending: boolean; updatedAt?: number }
interface Props {
  workspaces: Workspace[]; terminals: boolean; revision: number; selected?: string
  scope: string; onScope: (value: string) => void; search: string; onSearch: (value: string) => void
  environmentFilter: string; onEnvironmentFilter: (value: string) => void
  onDetails: OpenWorkspace; onWorkspaceChanged: (workspace: Workspace) => void; onFetched: (at: number) => void; onIssue: (id: string, issue?: PreviewIssue) => void
  workspaceCount: number; workspaceStatus: 'loading' | 'error' | 'ready'; refreshAction: ReactNode; footer: (notices: ReactNode) => ReactNode
}
const labels: Record<SessionTitleMark, string> = { attention: '需关注', busy: '处理中', ready: '就绪', error: '异常标记', unknown: '未标记' }
const marks: Record<SessionTitleMark, 'bell' | 'activity' | 'check' | 'alert' | 'terminal'> = { attention: 'bell', busy: 'activity', ready: 'check', error: 'alert', unknown: 'terminal' }
const sourceKey = (workspace: Workspace, agent: Agent) => `${workspace.id}:${agent.id}`
function templateName(workspace: Workspace) { return workspace.template || '未提供模板' }
const workspaceKey = (workspace: Workspace) => `${workspace.owner}/${workspace.name}`
const workspaceColorCount = 10
function timeLabel(at?: number) {
  if (!at) return '时间未知'
  const minutes = Math.max(0, Math.floor((Date.now() - at) / 60_000))
  return minutes < 1 ? '刚刚有活动' : minutes < 60 ? `${minutes} 分钟前有活动` : minutes < 1440 ? `${Math.floor(minutes / 60)} 小时前有活动` : `${Math.floor(minutes / 1440)} 天前有活动`
}
function Source({ workspace, agent, revision, onSnapshot, onFetched }: { workspace: Workspace; agent: Agent; revision: number; onSnapshot: (key: string, snapshot: SessionSnapshot) => void; onFetched: Props['onFetched'] }) {
  const snapshot = useSessionSnapshot(workspace.id, agent.id, true, `${revision}:${workspace.build}`)
  useEffect(() => { onSnapshot(sourceKey(workspace, agent), snapshot); if (snapshot.updatedAt) onFetched(snapshot.updatedAt) }, [workspace.id, agent.id, snapshot.sessions, snapshot.error, snapshot.loading, snapshot.updatedAt, onSnapshot, onFetched])
  return null
}
export function SessionBoard(props: Props) {
  const { workspaces, terminals, revision, onFetched, onDetails } = props
  const [snapshots, setSnapshots] = usePanelState<Record<string, SessionSnapshot>>('snapshots', {})
  const [view, setView] = usePanelState('view', 'all'), [template, setTemplate] = usePanelState('template', 'all'), [workspaceId, setWorkspaceId] = usePanelState('workspaceId', 'all')
  const [layout, setLayout] = usePanelState('layout', 'grid'), [group, setGroup] = usePanelState('group', 'none'), [sort, setSort] = usePanelState('sort', 'priority'), [scene, setScene] = usePanelState('scene', 'sessions')
  const [preview, setPreview] = usePanelState<{ targets: CardTarget[]; index: number } | undefined>('preview', undefined)
  const onSnapshot = useCallback((key: string, snapshot: SessionSnapshot) => setSnapshots(previous => ({ ...previous, [key]: snapshot })), [setSnapshots])
  const sources = workspaces.flatMap(workspace => workspace.status === 'running' && terminals ? workspace.agents.filter(agent => agent.status === 'connected' && agent.os === 'linux').map(agent => ({ workspace, agent })) : [])
  const cards = sources.flatMap(({ workspace, agent }) => {
    const snapshot = snapshots[sourceKey(workspace, agent)]
    return (snapshot?.sessions ?? []).filter(session => session.exists).map(session => ({ key: `${sourceKey(workspace, agent)}:${session.slot}`, workspace, agent, session, stale: !!snapshot?.error, previewPending: !!snapshot?.loading, updatedAt: snapshot?.updatedAt }))
  })
  const [savedColors, setSavedColors] = usePanelState<Record<string, number>>('workspaceColors', {})
  const workspaceColors = useMemo(() => {
    const next = { ...savedColors }
    const used = new Set(Object.values(next))
    let changed = false
    for (const key of [...new Set(cards.map(card => workspaceKey(card.workspace)))].sort()) {
      if (key in next) continue
      const color = Array.from({ length: workspaceColorCount }, (_, index) => index).find(index => !used.has(index)) ?? workspaceColorCount
      next[key] = color; used.add(color); changed = true
    }
    return changed ? next : savedColors
  }, [cards, savedColors])
  useEffect(() => { if (workspaceColors !== savedColors) setSavedColors(workspaceColors) }, [workspaceColors, savedColors, setSavedColors])
  const templates = [...new Set(workspaces.map(templateName))].sort()
  const counts = { all: cards.length, attention: cards.filter(card => ['attention', 'error'].includes(sessionTitle(card.session).mark)).length, busy: cards.filter(card => sessionTitle(card.session).mark === 'busy').length, ready: cards.filter(card => sessionTitle(card.session).mark === 'ready').length, unknown: cards.filter(card => sessionTitle(card.session).mark === 'unknown').length }
  const filtered = cards.filter(card => {
    const mark = sessionTitle(card.session).mark
    return (view === 'all' || (view === 'attention' ? mark === 'attention' || mark === 'error' : mark === view)) && (template === 'all' || templateName(card.workspace) === template) && (workspaceId === 'all' || workspaceId === card.workspace.id)  }).sort((a, b) => {
    return (sort === 'priority' ? compareSessionPriority(a.session, b.session) : sort === 'oldest' ? (a.session.activityAt ?? Infinity) - (b.session.activityAt ?? Infinity) : (b.session.activityAt ?? 0) - (a.session.activityAt ?? 0)) || a.workspace.owner.localeCompare(b.workspace.owner) || a.workspace.name.localeCompare(b.workspace.name) || a.agent.name.localeCompare(b.agent.name) || a.session.slot - b.session.slot || a.key.localeCompare(b.key)
  })
  const groups = group === 'none' ? [{ name: '', targets: filtered }] : [...new Set(filtered.map(card => group === 'workspace' ? card.workspace.name : templateName(card.workspace)))].map(name => ({ name, targets: filtered.filter(card => (group === 'workspace' ? card.workspace.name : templateName(card.workspace)) === name) }))
  const ordered = groups.flatMap(value => value.targets)
  const loading = sources.some(({ workspace, agent }) => !snapshots[sourceKey(workspace, agent)]?.sessions && !snapshots[sourceKey(workspace, agent)]?.error)
  const failures = sources.filter(({ workspace, agent }) => snapshots[sourceKey(workspace, agent)]?.error)
  const unlisted = sources.filter(({ workspace, agent }) => {
    const snapshot = snapshots[sourceKey(workspace, agent)]
    return snapshot?.sessions && !snapshot.error && !snapshot.loading && !snapshot.sessions.some(session => session.exists)
  })
  const unsupported = workspaces.flatMap(workspace => workspace.status === 'running' && terminals ? workspace.agents.filter(agent => agent.status === 'connected' && agent.os !== 'linux').map(agent => ({ workspace, agent })) : [])
  const environmentIssues = workspaceAttention(workspaces)
  const active = preview?.targets[preview.index]
  const liveActive = active ? cards.find(card => card.key === active.key) ?? active : undefined
  const activeAvailable = !active || sources.some(source => source.workspace.id === active.workspace.id && source.agent.id === active.agent.id)
  const currentTarget = useMemo(() => active ? `${active.key}` : '', [active?.key])
  function clear() { setView('all'); setTemplate('all'); setWorkspaceId('all') }
  return <>
    {sources.map(source => <Source key={sourceKey(source.workspace, source.agent)} {...source} revision={revision} onSnapshot={onSnapshot} onFetched={onFetched}/>)}
    <section className="dc-session-board" aria-label="会话总览">
      <div className="dc-board-metrics">
        <div className="dc-session-metrics" role="group" aria-label="按会话状态筛选">
          {([
            { key: 'all', title: '全部会话', icon: 'grid' },
            { key: 'attention', title: '需要关注', icon: 'bell' },
            { key: 'busy', title: '正在处理', icon: 'activity' },
            { key: 'ready', title: '已就绪', icon: 'check' },
          ] as const).map(metric => <button key={metric.key} className={`dc-board-metric dc-tone-${metric.key}`}
            aria-pressed={scene === 'sessions' && view === metric.key}
            onClick={() => { setScene('sessions'); setView(metric.key) }}>
            <span><Icon name={metric.icon}/>{metric.title}</span>
            <strong>{counts[metric.key]}<small>个会话</small></strong>
          </button>)}
        </div>
        <button className="dc-board-metric dc-tone-workspaces" aria-pressed={scene === 'workspaces'} onClick={() => setScene('workspaces')}>
          <span>工作区<Icon name="right"/></span>
          <strong>{props.workspaceCount}<small>个</small></strong>
          <WorkspaceFolder/>
        </button>
      </div>
      <div className="dc-board-controls"><div className="dc-board-toolbar">
      <div className="dc-board-filters"><div className="dc-scope-badges" aria-label="工作区范围"><button aria-pressed={props.scope === 'mine'} onClick={() => props.onScope('mine')} title="自己创建及共享给我的工作区">我的工作区</button><button aria-pressed={props.scope === 'all'} onClick={() => props.onScope('all')}>全部可访问</button></div>{scene === 'sessions' ? <>
        <select aria-label="按模板筛选" value={template} onChange={event => setTemplate(event.target.value)}><option value="all">所有模板</option>{templates.map(name => <option key={name} value={name}>{name}</option>)}</select>
        <select aria-label="按工作区筛选" value={workspaceId} onChange={event => setWorkspaceId(event.target.value)}><option value="all">所有工作区</option>{workspaces.map(workspace => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}</select>
        <select aria-label="会话分组" value={group === 'project' ? 'template' : group} onChange={event => setGroup(event.target.value)}><option value="none">不分组</option><option value="template">按模板分组</option><option value="workspace">按工作区分组</option></select>
        <div className="dc-board-sort-actions"><select aria-label="会话排序" value={sort} onChange={event => setSort(event.target.value)}><option value="priority">需关注优先</option><option value="recent">最近活动</option><option value="oldest">最早活动</option></select>{props.refreshAction}</div>
        {(template !== 'all' || workspaceId !== 'all' || view !== 'all') && <button className="dc-link-button" onClick={clear}>清除筛选</button>}
      </> : <><input aria-label="搜索工作区" placeholder="按工作区名称搜索" value={props.search} onChange={event => props.onSearch(event.target.value)}/><select aria-label="环境状态筛选（本页）" value={props.environmentFilter} onChange={event => props.onEnvironmentFilter(event.target.value)}><option value="all">所有环境状态</option>{Object.entries(statuses).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></>}</div>
      <div className="dc-board-view-actions">{scene === 'workspaces' && props.refreshAction}{scene === 'sessions' && <div className="dc-board-layout" aria-label="显示方式"><button aria-label="卡片视图" aria-pressed={layout === 'grid'} onClick={() => setLayout('grid')}><Icon name="grid"/></button><button aria-label="列表视图" aria-pressed={layout === 'list'} onClick={() => setLayout('list')}><Icon name="list"/></button></div>}</div>
      </div></div>
      {(props.workspaceStatus === 'loading' || scene === 'sessions' && loading) && <div className="dc-board-loading" role="status"><span className="dc-loading-spinner" aria-hidden="true"/>{props.workspaceStatus === 'loading' ? '正在读取工作区…' : '正在读取会话…'}</div>}
      {props.search && scene === 'sessions' && <p className="dc-board-note">当前限定工作区搜索：{props.search} <button onClick={() => props.onSearch('')}>清除工作区搜索</button></p>}
      {scene === 'sessions' ? <>
        <div className={`dc-session-cards ${layout === 'list' ? 'dc-cards-list' : ''}`}>{groups.map(section => <div className="dc-card-group" key={section.name}>{section.name && <h2>{section.name}<span>{section.targets.length} 个会话</span></h2>}{section.targets.map(card => {
          const title = sessionTitle(card.session)
          return <article key={card.key} className={`dc-session-card dc-mark-${title.mark}`} data-session-key={card.key}>
            <div className="dc-card-head"><div><span className={`dc-card-number dc-slot-${card.session.slot}`} aria-label={`会话 ${card.session.slot}`}>{card.session.slot}</span><h3><button onClick={() => setPreview({ targets: ordered, index: ordered.findIndex(target => target.key === card.key) })} title={title.text}>{title.text}</button></h3></div><span className="dc-card-badge" title={title.label}><Icon name={marks[title.mark]}/>{labels[title.mark]}</span></div>
            <div className="dc-card-output" onDoubleClick={() => setPreview({ targets: ordered, index: ordered.findIndex(target => target.key === card.key) })}><div><span><Icon name="message"/>最近终端输出</span><span>{card.stale ? '元数据过期' : timeLabel(card.session.activityAt)}</span></div><p title={card.session.previewError || undefined}>{card.session.preview || (card.session.previewError ? '快照暂不可用，打开控制台查看。' : card.previewPending ? '正在读取输出快照…' : '暂无输出快照，打开控制台查看。')}</p></div>
            <div className="dc-card-footer"><button className={`dc-card-workspace dc-project-color-${workspaceColors[workspaceKey(card.workspace)]}`} onClick={() => onDetails(card.workspace.id, undefined, card.agent.id)} title={`${card.workspace.owner}/${card.workspace.name} · ${card.agent.name}`}><Icon name="folder"/><span>{card.workspace.name}{card.workspace.agents.length > 1 ? ` / ${card.agent.name}` : ''}</span></button><button className="dc-card-open" aria-label={`打开会话：${title.text}`} title="打开控制台" onClick={() => setPreview({ targets: ordered, index: ordered.findIndex(target => target.key === card.key) })}><Icon name="arrow"/></button></div>
          </article>
        })}</div>)}</div>
        {props.workspaceStatus === 'ready' && !cards.length && !loading && <div className="dc-empty"><Icon name="terminal"/><h3>{terminals ? '当前页暂无已读取的会话' : '此安装未启用交互终端'}</h3><p>在工作区视图中选择 Agent，查看或启动 cc1～cc5。</p><button onClick={() => setScene('workspaces')}>查看工作区</button></div>}
        {!loading && cards.length > 0 && !filtered.length && <div className="dc-empty"><h3>没有匹配的会话</h3><button onClick={clear}>清除筛选</button></div>}
      </> : props.workspaceStatus === 'ready' && <div className="dc-workspace-panel"><WorkspaceList workspaces={workspaces.filter(workspace => props.environmentFilter === 'all' || workspace.status === props.environmentFilter)} selected={props.selected} onDetails={onDetails} terminals={terminals} revision={revision} onChanged={props.onWorkspaceChanged} onIssue={props.onIssue} onFetched={onFetched}/></div>}
      {props.footer((unlisted.length + unsupported.length + environmentIssues.length + failures.length > 0) && <details className="dc-board-notices">
        <summary aria-label={`查看工作区与读取提示（${unlisted.length + unsupported.length + environmentIssues.length + failures.length} 条）`} title="工作区与读取提示"><Icon name="circleAlert"/></summary>
        <div className="dc-board-notice-content">
          <h2>工作区与读取提示</h2>
          <div className="dc-board-unlisted">
            {unlisted.map(({ workspace, agent }) => <p key={sourceKey(workspace, agent)}><span className="dc-source-name">{workspace.owner}/{workspace.name} · {agent.name}</span><span title="探测当前 Agent 账号的 default 和 claude 两个 tmux socket；其他自定义 socket 需配置 tmuxSocket，直接运行在普通终端中的 CLI 不在此结果内。">已读取，未发现 claude-1～claude-5 会话</span><button onClick={() => onDetails(workspace.id, undefined, agent.id)}>查看详情</button></p>)}
            {unsupported.map(({ workspace, agent }) => <p key={sourceKey(workspace, agent)}><span className="dc-source-name">{workspace.owner}/{workspace.name} · {agent.name}</span><span>{agent.os ? `Agent 平台为 ${agent.os}，仅支持 Linux tmux` : 'Coder 未返回 Agent 平台，尚未读取会话'}</span><button onClick={() => onDetails(workspace.id, undefined, agent.id)}>查看详情</button></p>)}
            {environmentIssues.map(issue => <p key={issue.id}><span className="dc-source-name">{issue.workspace.name}</span><span>{issue.description}</span><button onClick={() => onDetails(issue.workspace.id)}>环境详情</button></p>)}
            {failures.map(({ workspace, agent }) => <p key={sourceKey(workspace, agent)}><span className="dc-source-name">{workspace.owner}/{workspace.name} · {agent.name}</span><span>{snapshots[sourceKey(workspace, agent)]?.error}</span><button onClick={() => onDetails(workspace.id, undefined, agent.id)}>查看详情</button></p>)}
          </div>
        </div>
      </details>)}
    </section>
    {liveActive && activeAvailable && <TerminalDialog key={currentTarget} workspace={liveActive.workspace} agent={liveActive.agent} session={liveActive.session} readonly={false} start={false} onClose={() => setPreview(undefined)} navigation={{ index: preview!.index, total: preview!.targets.length, previous: preview!.index > 0 ? () => setPreview(value => value ? { ...value, index: value.index - 1 } : value) : undefined, next: preview!.index < preview!.targets.length - 1 ? () => setPreview(value => value ? { ...value, index: value.index + 1 } : value) : undefined }}/ >}
    {preview && !activeAvailable && <div className="dc-error" role="alert">该会话的工作区或 Agent 已离线。<button onClick={() => setPreview(undefined)}>关闭会话预览</button></div>}
  </>
}
