import { randomUUID } from 'node:crypto'
import type { Login } from './auth.ts'
import { runProbe } from './coder-pty.ts'
import { AppError } from './errors.ts'
import { quote, type TerminalConfig } from './session-discovery.ts'

export function socketCommand(config: TerminalConfig, nonce: string): string {
  const body = `printf '\\nDSH_SOCKET_${nonce}\\n'; if ! command -v tmux >/dev/null 2>&1; then printf 'ERROR:no_tmux\\n'; else s=; for n in default claude; do v=$(tmux -L "$n" list-sessions -F '#S' 2>&1); r=$?; if [ "$r" = 0 ]; then printf '%s\\n' "$v" | grep -Eq ${quote(`^${config.sessionPrefix}[1-5]$`)} && s="$s $n"; else case "$v" in *'no server running'*|*'No such file or directory'*) ;; *) printf 'ERROR:permission\\n';; esac; fi; done; set -- $s; case $# in 0) printf 'SOCKET:default\\n';; 1) printf 'SOCKET:%s\\n' "$1";; *) printf 'ERROR:ambiguous\\n';; esac; fi; printf 'DSH_SOCKET_END_${nonce}\\n'`
  return `sh -c ${quote(body)}`
}
export function parseSocket(output: string, nonce: string): 'default' | 'claude' {
  const begin = `DSH_SOCKET_${nonce}`, end = `DSH_SOCKET_END_${nonce}`
  const start = output.indexOf(begin), finish = output.indexOf(end, start + begin.length)
  if (start < 0 || finish < 0) throw new AppError('socket_format', 'tmux socket 探测结果不完整。', 502)
  const rows = output.slice(start + begin.length, finish).replace(/\r/g, '').trim().split('\n')
  if (rows.includes('ERROR:no_tmux')) throw new AppError('tmux_unavailable', '目标未安装 tmux；请先配置 workspace template。', 409)
  if (rows.includes('ERROR:permission')) throw new AppError('tmux_unavailable', '无权访问远端 tmux socket。', 409)
  if (rows.includes('ERROR:ambiguous')) throw new AppError('ambiguous_socket', 'default 和 claude 两个 tmux socket 都有会话，请在插件配置中指定 tmuxSocket 后再连接。', 409)
  if (rows.length !== 1 || !/^SOCKET:(default|claude)$/.test(rows[0]!)) throw new AppError('socket_format', 'tmux socket 探测结果不正确。', 502)
  return rows[0]!.slice(7) as 'default' | 'claude'
}
// 启动器可使用不同 socket；只接受属于此连接进程树且附着目标会话的客户端。
export function attachmentSocketCommand(config: TerminalConfig, slot: number, pid: number, nonce: string): string {
  if (!Number.isSafeInteger(pid) || pid < 2 || !Number.isInteger(slot) || slot < 1 || slot > 5) throw new Error('Invalid attachment identity')
  const body = `export LC_ALL=C; printf '\nDSH_ATTACHED_${nonce}\n'; for socket in default claude; do v=$(tmux -L "$socket" list-clients -F '#{client_pid}|#{session_name}' 2>&1); r=$?; if [ "$r" != 0 ]; then case "$v" in *'no server running'*|*'No such file or directory'*) continue;; *) printf 'ERROR:tmux\n'; continue;; esac; fi; while IFS='|' read -r p name; do [ "$name" = ${quote(`${config.sessionPrefix}${slot}`)} ] || continue; n=0; while [ "$n" -lt 32 ]; do case "$p" in ''|*[!0-9]*) break;; esac; [ "$p" -gt 1 ] || break; if [ "$p" = '${pid}' ]; then printf 'SOCKET:%s\n' "$socket"; break; fi; p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d '[:space:]'); n=$((n+1)); done; done <<EOF
$v
EOF
done; printf 'DSH_ATTACHED_END_${nonce}\n'`
  return `sh -c ${quote(body)}`
}
export function parseAttachmentSocket(output: string, nonce: string): 'default' | 'claude' {
  const begin = `DSH_ATTACHED_${nonce}`, end = `DSH_ATTACHED_END_${nonce}`
  const start = output.indexOf(begin), finish = output.indexOf(end, start + begin.length)
  if (start < 0 || finish < 0) throw new AppError('socket_format', '无法确认终端实际连接的 tmux socket。', 502)
  const rows = output.slice(start + begin.length, finish).replace(/\r/g, '').trim().split('\n')
  if (rows.length !== 1 || !/^SOCKET:(default|claude)$/.test(rows[0]!)) throw new AppError('tmux_unavailable', '无法确认终端实际连接的 tmux socket；请重新查询。', 409)
  return rows[0]!.slice(7) as 'default' | 'claude'
}
/** Resolve per Agent; never apply one shared workspace's socket to another target. */
export class SessionSockets {
  private cache = new Map<string, { until: number; value: Promise<TerminalConfig> }>()
  private active = 0
  constructor(private config: TerminalConfig) {}
  clear(): void { this.cache.clear() }
  resolve(login: Login, agentId: string, fresh = false): Promise<TerminalConfig> {
    if (this.config.tmuxSocket !== undefined) return Promise.resolve(this.config)
    const key = `${login.generation}:${agentId}`, cached = this.cache.get(key)
    if (cached && (!fresh || cached.until === Infinity) && cached.until > Date.now()) return cached.value
    if (this.active >= 4) return Promise.reject(new AppError('probe_limit', '正在读取其他会话，请稍后重试。', 429))
    ++this.active
    const nonce = randomUUID().replaceAll('-', '')
    const value = runProbe(login.api, agentId, socketCommand(this.config, nonce), `DSH_SOCKET_END_${nonce}`, login.signal)
      .then(output => ({ ...this.config, tmuxSocket: parseSocket(output, nonce) })).finally(() => { --this.active })
    const entry = { until: Infinity, value }; this.cache.set(key, entry)
    void value.then(() => { entry.until = Date.now() + 5000 }, () => { if (this.cache.get(key) === entry) this.cache.delete(key) })
    if (this.cache.size > 64) this.cache.delete(this.cache.keys().next().value!)
    return value
  }
}
