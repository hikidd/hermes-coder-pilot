import { AppError } from './errors.ts'
import { quote, sessionName, tmux, type TerminalConfig } from './session-discovery.ts'
import type { Slot } from '../shared/contracts.ts'

export interface SessionIdentity { serverPid: number; id: string; created: number }
export interface StopObservation { sessionState: 'stopped' | 'running'; message: string; code?: string }
export type StopMode = 'graceful' | 'force'

export function stopMode(value: unknown = 'graceful'): StopMode {
  if (value !== 'graceful' && value !== 'force') throw new AppError('invalid_stop_mode', 'mode 仅支持 graceful 或 force。')
  return value
}
export function stopProbeCommand(config: TerminalConfig, slot: Slot, nonce: string, serverPid?: number): string {
  if (serverPid !== undefined && (!Number.isSafeInteger(serverPid) || serverPid < 2)) throw new Error('Invalid tmux server identity')
  const missing = serverPid === undefined ? "printf 'ERROR:tmux\\n'" : `case "$v" in *'no server running'*|*'No such file or directory'*) if [ -r /proc/self/status ] && [ ! -e /proc/${serverPid} ]; then printf 'ABSENT\\n'; else printf 'ERROR:tmux\\n'; fi;; *) printf 'ERROR:tmux\\n';; esac`
  const name = sessionName(config, slot)
  // 不把权限错误或不可解析的响应当成“会话不存在”。只输出目标会话的身份。
  const body = `export LC_ALL=C; printf '\\nDSH_STOP_${nonce}\\n'; v=$(${tmux(config)} list-sessions -F '#{session_name}|#{pid}|#{session_id}|#{session_created}' 2>&1); r=$?; if [ "$r" = 0 ]; then found=0; while IFS='|' read -r name pid id created; do case "$name" in ''|*'|'*) printf 'ERROR:tmux\\n'; continue;; esac; case "$id" in '$'*) idnum=\${id#?};; *) idnum=;; esac; case "$pid:$idnum:$created" in *[!0-9:]*|:*|*::*|*:) printf 'ERROR:tmux\\n'; continue;; esac; if [ "$name" = ${quote(name)} ]; then printf 'SESSION:%s|%s|%s\\n' "$pid" "$id" "$created"; found=1; fi; done <<EOF
$v
EOF
[ "$found" = 1 ] || printf 'ABSENT\\n'; else ${missing}; fi; printf 'DSH_STOP_END_${nonce}\\n'`
  return `sh -c ${quote(body)}`
}
function frame(output: string, nonce: string, kind: 'STOP' | 'KILL'): string {
  const begin = `DSH_${kind}_${nonce}`, end = `DSH_${kind}_END_${nonce}`
  const start = output.indexOf(begin), finish = output.indexOf(end, start + begin.length)
  if (start < 0 || finish < 0) throw new AppError('stop_format', '结束会话的远端响应不完整。', 502)
  return output.slice(start + begin.length, finish).replace(/\r/g, '').trim()
}
export function parseStopProbe(output: string, nonce: string): SessionIdentity | undefined {
  const value = frame(output, nonce, 'STOP')
  if (value === 'ABSENT') return undefined
  if (value === 'ERROR:tmux') throw new AppError('tmux_unavailable', '无法核对远端会话；请检查 tmux、socket 和访问权限。', 409)
  const match = /^SESSION:([1-9]\d*)\|(\$\d+)\|([1-9]\d*)$/.exec(value)
  if (!match || !Number.isSafeInteger(Number(match[1])) || !Number.isSafeInteger(Number(match[3]))) throw new AppError('stop_format', '远端会话身份格式不正确。', 502)
  return { serverPid: Number(match[1]), id: match[2]!, created: Number(match[3]) }
}
export function sameSession(a: SessionIdentity, b: SessionIdentity): boolean {
  return a.serverPid === b.serverPid && a.id === b.id && a.created === b.created
}
export function killSessionCommand(config: TerminalConfig, slot: Slot, identity: SessionIdentity, nonce: string): string {
  if (!Number.isSafeInteger(identity.serverPid) || identity.serverPid < 2 || !/^\$\d+$/.test(identity.id) || !Number.isSafeInteger(identity.created) || identity.created < 1) throw new Error('Invalid tmux session identity')
  const name = sessionName(config, slot), t = tmux(config)
  const expected = `${identity.serverPid}|${identity.id}|${identity.created}|${name}`
  // 会话名可能被重新使用；核对 server PID、session ID 和创建时间后，仅按 ID 结束原会话。
  const body = `export LC_ALL=C; printf '\\nDSH_KILL_${nonce}\\n'; v=$(${t} display-message -p -t ${quote(identity.id + ':')} '#{pid}|#{session_id}|#{session_created}|#{session_name}' 2>/dev/null); if [ "$v" = ${quote(expected)} ]; then if ${t} kill-session -t ${quote(identity.id)} >/dev/null 2>&1; then printf 'SENT\\n'; else printf 'ERROR:kill\\n'; fi; else printf 'CHANGED\\n'; fi; printf 'DSH_KILL_END_${nonce}\\n'`
  return `sh -c ${quote(body)}`
}
export function parseKillSession(output: string, nonce: string): void {
  const value = frame(output, nonce, 'KILL')
  if (value === 'SENT') return
  if (value === 'CHANGED') throw new AppError('session_changed', '目标会话身份已变化，未结束新的会话；请重新查询。', 409)
  if (value === 'ERROR:kill') throw new AppError('stop_failed', '远端结束命令失败；请查询会话的当前状态。', 409)
  throw new AppError('stop_format', '远端结束命令的响应格式不正确。', 502)
}
