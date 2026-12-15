import { useContext, useEffect, useId, useRef, useState } from 'react'
import { Terminal } from '@xterm/xterm'
import { FitAddon } from '@xterm/addon-fit'
import type { Agent, Session, Workspace } from '../shared/contracts.ts'
import { api, errorMessage } from './api.ts'
import { ExternalUrlContext } from './external-url.ts'
import { useCoderTheme } from './CoderTheme.tsx'
import { TERMINAL_THEMES } from './theme.ts'
import { SessionTitle } from './SessionTitle.tsx'
import { resolveTerminalTransport, snapshotDisplay, TerminalClient } from './terminal-client.ts'
import { useSessionSnapshot } from './SessionSnapshots.tsx'
import { WorkbenchIcon as Icon } from './WorkbenchIcon.tsx'
interface Navigation { index: number; total: number; previous?: () => void; next?: () => void }
export function TerminalDialog({ workspace, agent, session, readonly, start, onClose, navigation }: { workspace: Workspace; agent: Agent; session: Session; readonly: boolean; start: boolean; onClose: () => void; navigation?: Navigation }) {
  const { theme } = useCoderTheme()
  const openExternal = useContext(ExternalUrlContext)
  const helpId = useId()
  const [helpOpen, setHelpOpen] = useState(false)
  const { refresh } = useSessionSnapshot(workspace.id, agent.id, true)
  const confirmation = useRef<HTMLDialogElement>(null), ending = useRef(false), mounted = useRef(true)
  const [confirmEnd, setConfirmEnd] = useState(false), [stopping, setStopping] = useState(false), [stopAttempted, setStopAttempted] = useState(false)
  const [stopMessage, setStopMessage] = useState(''), [stopError, setStopError] = useState(false)
  const terminalRef = useRef<Terminal | undefined>(undefined)
  const dialogRef = useRef<HTMLDialogElement>(null); const containerRef = useRef<HTMLDivElement>(null); const clientRef = useRef<TerminalClient>(undefined)
  const [connected, setConnected] = useState(false); const [writable, setWritable] = useState(false); const [message, setMessage] = useState('正在附着远端会话…'); const [failed, setFailed] = useState(false); const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    mounted.current = true
    const dialog = dialogRef.current!; const focus = document.activeElement as HTMLElement | null; dialog.showModal()
    const styles = getComputedStyle(dialog)
    const mono = styles.getPropertyValue('--dc-font-mono').trim() || 'monospace'
    const terminal = new Terminal({ cursorBlink: true, scrollback: 1500, convertEol: false, disableStdin: true, fontFamily: mono, fontSize: 14, logLevel: 'off', theme: TERMINAL_THEMES[theme], allowProposedApi: false, allowTransparency: false,
      linkHandler: {
        // 保留 xterm 对终端输出链接的 HTTP(S) 限制和原有确认提示。
        allowNonHttpProtocols: false,
        activate: (_event, url) => {
          if (window.confirm(`Do you want to navigate to ${url}?\n\nWARNING: This link could potentially be dangerous`)) void openExternal(url)
        },
      },
    })
    terminalRef.current = terminal
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(containerRef.current!); fit.fit()
    let active = true; let currentWritable = false; let currentConnected = false; let lock = false; let resizeFrame = 0
    const scheduleFit = () => { cancelAnimationFrame(resizeFrame); resizeFrame = requestAnimationFrame(() => { if (active) fit.fit() }) }
    const observer = new ResizeObserver(scheduleFit); observer.observe(containerRef.current!)
    void document.fonts.ready.then(() => { if (active) scheduleFit() })
    const resize = terminal.onResize(size => { clientRef.current?.invalidateSnapshot(); if (currentWritable && currentConnected && !ending.current) clientRef.current?.action({ action: 'resize', cols: Math.min(500, Math.max(2, size.cols)), rows: Math.min(300, Math.max(2, size.rows)) }) })
    const input = terminal.onData(data => { if (currentWritable && currentConnected && !lock && !ending.current) clientRef.current?.action({ action: 'input', data }) })
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type === 'keydown' && event.key === 'Escape') event.preventDefault()
      if (event.type === 'keydown' && event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) { if (currentWritable && currentConnected && !lock && !ending.current) clientRef.current?.action({ action: 'input', data: '\x1b\r' }); return false }
      if (event.ctrlKey && event.shiftKey && event.code === 'KeyC' && terminal.hasSelection()) { if (event.type === 'keydown') void navigator.clipboard.writeText(terminal.getSelection()).catch(() => { if (active) setMessage('无法写入剪贴板，请使用系统复制菜单。') }); return false }
      return true
    })
    void api.state().then(state => {
      if (!active) return undefined
      const transport = resolveTerminalTransport(state.terminalTransport)
      return api.open({ workspaceId: workspace.id, agentId: agent.id, slot: session.slot }, readonly, start).then(handle => ({ handle, transport }))
    }).then(result => {
      if (!result) return
      const { handle, transport } = result
      if (!active) { void api.close(handle.id); return }
      const client = new TerminalClient(handle, {
        reset: () => terminal.reset(),
        snapshot: async snapshot => { if (active) await new Promise<void>(resolve => terminal.write(snapshotDisplay(snapshot, terminal.cols, terminal.rows), resolve)) },
        error: value => { if (active) { currentConnected = false; terminal.options.disableStdin = true; setConnected(false); setMessage(value); if (value.includes('输入已锁定')) { lock = true; setFailed(true) } } },
        frame: async frame => {
          if (!active) return
          if (frame.type === 'reset') terminal.reset()
          else if (frame.type === 'output') {
            const data = Uint8Array.from(atob(frame.data), value => value.charCodeAt(0))
            await new Promise<void>(resolve => terminal.write(data, resolve))
          } else if (frame.type === 'state') {
            const newlyWritable = frame.connected && frame.writable && (!currentConnected || !currentWritable)
            currentConnected = frame.connected; currentWritable = frame.writable; setConnected(frame.connected); setWritable(frame.writable)
            terminal.options.disableStdin = !frame.connected || !frame.writable || lock || ending.current
            setMessage(frame.message ?? (frame.connected ? (frame.writable ? '已连接' : '已连接 · 只读') : '连接已断开'))
            if (newlyWritable && !lock && !ending.current) { client.action({ action: 'resize', cols: Math.min(500, Math.max(2, terminal.cols)), rows: Math.min(300, Math.max(2, terminal.rows)) }); terminal.focus() }
          } else if (frame.type === 'end') { currentConnected = false; currentWritable = false; setMessage(frame.message); setConnected(false); setWritable(false); setFailed(true); terminal.options.disableStdin = true }
        },
      }, transport)
      clientRef.current = client; void client.read()
    }).catch(error => { if (active) { setMessage(errorMessage(error)); setFailed(true) } })
    return () => { active = false; mounted.current = false; cancelAnimationFrame(resizeFrame); observer.disconnect(); resize.dispose(); input.dispose(); clientRef.current?.close(); clientRef.current = undefined; terminalRef.current = undefined; terminal.dispose(); dialog.close(); focus?.focus() }
  }, [openExternal])
  useEffect(() => { if (terminalRef.current) terminalRef.current.options.theme = TERMINAL_THEMES[theme] }, [theme])
  useEffect(() => {
    const dialog = confirmation.current!
    if (confirmEnd) { if (!dialog.open) dialog.showModal() }
    else if (dialog.open) dialog.close()
  }, [confirmEnd])
  async function endSession(mode: 'graceful' | 'force') {
    const client = clientRef.current
    if (!client || ending.current || !writable || readonly) return
    ending.current = true; setStopAttempted(true); setStopping(true); setConfirmEnd(false); setStopMessage(''); setStopError(false)
    if (terminalRef.current) terminalRef.current.options.disableStdin = true
    try {
      const result = await client.stop(mode)
      if (!mounted.current) return
      if (result.sessionState === 'stopped') { onClose(); return }
      setStopMessage(`${result.message} 请刷新会话列表核对，或关闭后重新打开终端。`)
      setStopError(true)
    } catch (error) {
      if (mounted.current) { setStopError(true); setStopMessage(`${errorMessage(error)} 结束结果无法确认，不会自动重试；请刷新会话列表核对。`) }
    } finally {
      if (mounted.current) setStopping(false)
      void refresh()
    }
  }
  return <dialog data-coder-theme={theme} ref={dialogRef} aria-label="会话控制台" onDoubleClick={event => { event.stopPropagation(); event.nativeEvent.stopImmediatePropagation() }} className={`dc-root dc-terminal-dialog ${navigation ? 'dc-terminal-viewer' : ''} ${maximized ? 'dc-maximized' : ''}`} onKeyDown={event => { if (!navigation || (event.target as HTMLElement).closest('.dc-terminal-container,.dc-confirm,input,select,textarea') || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return; if (event.key === 'ArrowLeft' && navigation.previous) { event.preventDefault(); navigation.previous() } else if (event.key === 'ArrowRight' && navigation.next) { event.preventDefault(); navigation.next() } }} onClick={event => { if (event.target === event.currentTarget) onClose() }} onCancel={event => { event.preventDefault(); event.stopPropagation(); onClose() }}>
    {navigation && <button className="dc-viewer-arrow dc-viewer-previous" aria-label="上一个会话" disabled={!navigation.previous} onClick={navigation.previous}><Icon name="left"/></button>}
    <div className="dc-terminal-panel">
    <header className="dc-terminal-header" onDoubleClick={event => { event.stopPropagation(); event.nativeEvent.stopImmediatePropagation(); if ((event.target as Element).closest('button,select,input,textarea,a,[role="button"]')) return; event.preventDefault(); setMaximized(value => !value) }}>
      <div className="dc-terminal-heading"><h2><SessionTitle session={session}/></h2><span className="dc-eyebrow" title={`${workspace.owner}/${workspace.name} · ${agent.name} · cc${session.slot}`}>{workspace.owner}/{workspace.name} · {agent.name} · {session.slot}</span></div>
      <span className={`dc-terminal-connection ${connected ? 'dc-connected' : 'dc-muted'}`} role={stopError ? 'alert' : 'status'}>{stopping ? '正在结束会话…' : stopMessage || message}</span>
      {navigation && <span className="dc-terminal-position" aria-live="polite">{navigation.index + 1} / {navigation.total}</span>}
      <div className="dc-terminal-actions"><button disabled={!writable || !connected || failed || stopAttempted} onClick={() => clientRef.current?.action({ action: 'input', data: '\x03' })} title="中断（Ctrl+C）：只发送一次，空闲时可能清空输入。">中断</button><button className="dc-terminal-stop" disabled={readonly || !writable || stopAttempted} onClick={() => setConfirmEnd(true)} title="结束当前 cc 会话及其中运行的任务，确认后执行。">{stopping ? '正在结束…' : '结束会话'}</button>
        <div className="dc-terminal-help"><button className="dc-terminal-icon" aria-label="终端使用说明" aria-describedby={helpId} aria-controls={helpId} aria-expanded={helpOpen} onClick={() => setHelpOpen(value => !value)}>?</button><div id={helpId} className="dc-terminal-help-text" role="tooltip" hidden={!helpOpen}><p>Enter 直接发送，Ctrl+Shift+C 复制选区。权限确认在终端中操作。</p><p>关闭仅断开当前视图，远端会话保留。“结束会话”经确认后会结束当前 cc，会影响连接它的所有客户端。</p><p>你和 Hermes 可同时操作同一会话，无需授权或交接。Ctrl+C 不保证停止所有后台任务；历史回滚有限。</p></div></div>
        <button className="dc-terminal-icon" onClick={() => setMaximized(value => !value)} aria-label={maximized ? '恢复终端大小' : '最大化终端'} title={maximized ? '恢复大小' : '最大化'}>{maximized ? '↙' : '↗'}</button><button className="dc-terminal-icon" onClick={onClose} aria-label="关闭终端" title="关闭">×</button>
      </div>
    </header>
    <div className="dc-terminal-container"><div ref={containerRef} className="dc-terminal-mount"/></div>
    </div>
    <dialog data-coder-theme={theme} ref={confirmation} className="dc-root dc-confirm" aria-label={`结束 cc${session.slot} 会话`} onCancel={event => { event.preventDefault(); event.stopPropagation(); setConfirmEnd(false) }} onKeyDown={event => event.stopPropagation()}>
      <h2>结束 cc{session.slot} 会话？</h2>
      <p><strong>{workspace.owner}/{workspace.name} · {agent.name} · cc{session.slot}</strong></p>
      <p>正常结束要求当前会话处于空闲且输入框为空，不会自动升级为强制结束。强制结束会中断正在运行的任务。会话结束后所有连接此会话的终端都会断开，其他 cc 会话不受影响。</p>
      <div className="dc-confirm-actions"><button autoFocus onClick={() => setConfirmEnd(false)}>取消</button><button disabled={stopping || stopAttempted || !writable} onClick={() => void endSession('graceful')}>正常结束</button><button className="dc-primary" disabled={stopping || stopAttempted || !writable} onClick={() => void endSession('force')}>强制结束</button></div>
    </dialog>
    {navigation && <button className="dc-viewer-arrow dc-viewer-next" aria-label="下一个会话" disabled={!navigation.next} onClick={navigation.next}><Icon name="right"/></button>}
  </dialog>
}
