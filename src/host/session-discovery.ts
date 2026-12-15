import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { SLOTS, type Session, type Slot } from '../shared/contracts.ts'
import type { Login } from './auth.ts'
import { AppError, text } from './errors.ts'
import { runProbe } from './coder-pty.ts'
export interface TerminalConfig { directory: string; sessionPrefix: string; tmuxSocket?: string; terminals: boolean }
export function configDefaults(input: Partial<TerminalConfig> = {}): TerminalConfig {
  const config = { directory: '/home/coder/workspace', sessionPrefix: 'claude-', terminals: true, ...input }
  if (!/^\/[\w/. -]{0,500}$/.test(config.directory) || !/^[a-zA-Z0-9_-]{1,60}$/.test(config.sessionPrefix) || (config.tmuxSocket !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(config.tmuxSocket))) throw new Error('Invalid trusted coder-pilot terminal configuration')
  return config
}
export function quote(value: string): string { return `'${value.replace(/'/g, `'"'"'`)}'` }
export function tmux(config: TerminalConfig): string { return `tmux${config.tmuxSocket ? ` -L ${quote(config.tmuxSocket)}` : ''}` }
export function sessionName(config: TerminalConfig, slot: Slot): string {
  if (!SLOTS.includes(slot)) throw new AppError('invalid_slot', '只允许 cc1～cc5。')
  return `${config.sessionPrefix}${slot}`
}
export function discoveryCommand(config: TerminalConfig, nonce: string): string {
  // Coder's PTY initialization contains this entire command. Keep it compact:
  // some Agent versions use one Read (not ReadFull) for the length-prefixed JSON.
  // This reduces exposure to that upstream defect; it is NOT a framing guarantee.
  // A function avoids repeating even the trusted socket argument for every slot.
  const body = `t(){ ${tmux(config)} "$@"; }; printf '\\nDSH_BEGIN_${nonce}\\n'; if ! command -v tmux >/dev/null 2>&1; then printf 'ERROR:no_tmux\\n'; else err=$(t list-sessions 2>&1 >/dev/null); case "$err" in *denied*|*Permission*) printf 'ERROR:permission\\n';; *) for slot in ${SLOTS.join(' ')}; do s=${quote(config.sessionPrefix)}$slot; if t has-session -t "=$s" 2>/dev/null; then printf '%s|1|' "$slot"; t display-message -p -t "=$s:" '#{session_attached}' | tr -d '\\r\\n'; for fmt in '#{window_name}' '#{pane_title}' '#{pane_current_command}'; do printf '|'; t display-message -p -t "=$s:" "$fmt" | base64 | tr -d '\\r\\n'; done; printf '\\n'; else printf '%s|0|0|||\\n' "$slot"; fi; done;; esac; fi; printf 'DSH_END_${nonce}\\n'`
  return `sh -c ${quote(body)}`
}
export function parseSessions(output: string, nonce: string): Session[] {
  const begin = `DSH_BEGIN_${nonce}`; const end = `DSH_END_${nonce}`
  const start = output.indexOf(begin); const finish = output.indexOf(end, start + begin.length)
  if (start < 0 || finish < 0) throw new AppError('probe_format', '会话元数据帧不完整。', 502)
  const body = output.slice(start + begin.length, finish).replace(/\r/g, '').trim()
  if (body.startsWith('ERROR:')) throw new AppError('tmux_unavailable', body.includes('no_tmux') ? '目标未安装 tmux；请先配置 workspace template。' : '无权访问远端 tmux socket。', 409)
  const lines = body.split('\n')
  return SLOTS.map(slot => {
    const row = lines.find(line => line.startsWith(`${slot}|`))?.split('|')
    if (!row || row.length !== 6 || !/^[01]$/.test(row[1]!) || !/^\d+$/.test(row[2]!)) throw new AppError('probe_format', '会话元数据格式不正确。', 502)
    const decode = (value: string) => { if (!/^[\w+/=]*$/.test(value)) throw new AppError('probe_format', '会话标题编码不正确。', 502); return text(Buffer.from(value, 'base64').toString('utf8').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, ''), 300) }
    return { slot, exists: row[1] === '1', attached: Number(row[2]), title: decode(row[3]!), paneTitle: decode(row[4]!), command: decode(row[5]!) }
  })
}
export class SessionDiscovery {
  private active = 0
  private cache = new Map<string, { until: number; value: Promise<Session[]> }>()
  constructor(private config: TerminalConfig) {}
  clear(): void { this.cache.clear() }
  list(login: Login, agentId: string, fresh = false, config = this.config): Promise<Session[]> {
    const key = `${login.generation}:${agentId}:${config.tmuxSocket ?? ''}`; const cached = this.cache.get(key)
    if (cached && (!fresh || cached.until === Infinity) && cached.until > Date.now()) return cached.value
    if (this.active >= 4) return Promise.reject(new AppError('probe_limit', '正在读取其他会话，请稍后重试。', 429))
    ++this.active
    const nonce = randomUUID().replaceAll('-', '')
    const attempt = () => runProbe(login.api, agentId, discoveryCommand(config, nonce), `DSH_END_${nonce}`, login.signal)
    // Metadata only: keep the existing single retry.
    const probe = async () => {
      try { return await attempt() }
      catch (error) {
        if (!(error instanceof AppError) || error.code !== 'probe_closed' || login.signal.aborted) throw error
        await delay(200, undefined, { signal: login.signal })
        return attempt()
      }
    }
    const value = probe().then(output => parseSessions(output, nonce)).finally(() => { --this.active })
    const entry = { until: Infinity, value }; this.cache.set(key, entry)
    void value.then(() => { entry.until = Date.now() + 5000 }, () => { if (this.cache.get(key) === entry) this.cache.delete(key) })
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!)
    return value
  }
}
export function attachCommand(config: TerminalConfig, slot: Slot, nonce: string, start: boolean): string {
  const session = sessionName(config, slot), t = tmux(config)
  const pid = `printf '\\036DSH_${nonce}:%s\\037\\n' "$$"; `
  const fail = (code: string) => `printf '\\nDSH_ERROR_${nonce}:${code}\\n'; exit 1`
  // cc launchers can be aliases/functions from .bashrc, not executables on the Agent's PATH.
  const launch = `e(){ printf '\\nDSH_ERROR_${nonce}:%s\\n' "$1"; exit 1; }; cd -- ${quote(config.directory)} || e invalid_directory; PATH="$PATH:$HOME/.local/bin:$HOME/bin"; export PATH; command -v cc${slot} >/dev/null 2>&1 || e missing_launcher; eval cc${slot}; r=$?; [ "$r" = 0 ] || e launcher_failed; exit "$r"`
  const shell = `case "\${SHELL##*/}" in bash|zsh|ksh) s=$SHELL;; *) s=$(command -v bash || command -v sh);; esac; exec "$s" -lic ${quote(launch)}; `
  const preflight = start ? `if ! ${t} has-session -t ${quote(`=${session}`)} 2>/dev/null; then ${shell}fi; ` : ''
  // Existing sessions never pass through a launcher or a cwd change. No -d: VS Code stays attached.
  return `sh -c ${quote(`command -v tmux >/dev/null 2>&1 || { ${fail('missing_tmux')}; }; ${pid}${preflight}exec ${t} attach-session -t ${quote(`=${session}`)}`)}`
}
export function detachCommand(config: TerminalConfig, slot: Slot, pid: number, nonce: string): string {
  if (!Number.isSafeInteger(pid) || pid < 2) throw new Error('Invalid attachment PID')
  // A shell alias/function can leave the tmux client as a descendant of the reported shell.
  const clients = `t list-clients -F '#{client_pid}|#{client_name}|#{session_name}' 2>/dev/null | while IFS='|' read -r p client session; do [ "$session" = ${quote(sessionName(config, slot))} ] || continue; n=0; while [ "$n" -lt 32 ]; do case "$p" in ''|*[!0-9]*) break;; esac; [ "$p" -gt 1 ] || break; if [ "$p" = '${pid}' ]; then t detach-client -t "$client"; break; fi; p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d '[:space:]'); n=$((n+1)); done; done`
  const standard = !config.tmuxSocket || ['default', 'claude'].includes(config.tmuxSocket)
  const scan = standard ? `t(){ tmux -L "$socket" "$@"; }; for socket in default claude; do ${clients}; done` : `t(){ ${tmux(config)} "$@"; }; ${clients}`
  return `sh -c ${quote(`${scan}; printf '\\nDSH_CLEAN_${nonce}\\n'`)}`
}
