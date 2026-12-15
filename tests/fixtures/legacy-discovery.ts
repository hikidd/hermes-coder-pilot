// Exact pre-0.2.6 query generator, retained only to reproduce large-init short reads.
import { SLOTS } from '../../src/shared/contracts.ts'
import { quote, tmux, sessionName, type TerminalConfig } from '../../src/host/session-discovery.ts'
export function legacyDiscoveryCommand(config: TerminalConfig, nonce: string): string {
  const t = tmux(config)
  const lines = SLOTS.map(slot => {
    const target = quote(`=${sessionName(config, slot)}`)
    const pane = quote(`=${sessionName(config, slot)}:`)
    return `if ${t} has-session -t ${target} 2>/dev/null; then printf '${slot}|1|'; ${t} display-message -p -t ${pane} '#{session_attached}' | tr -d '\\r\\n'; for fmt in '#{window_name}' '#{pane_title}' '#{pane_current_command}'; do printf '|'; ${t} display-message -p -t ${pane} "$fmt" | base64 | tr -d '\\r\\n'; done; printf '\\n'; else printf '${slot}|0|0|||\\n'; fi`
  }).join('; ')
  // Suppress a shell's startup noise and preserve field boundaries even for hostile titles.
  return `sh -c ${quote(`printf '\\nDSH_BEGIN_${nonce}\\n'; if ! command -v tmux >/dev/null 2>&1; then printf 'ERROR:no_tmux\\n'; else err=$(${t} list-sessions 2>&1 >/dev/null); case "$err" in *denied*|*Permission*) printf 'ERROR:permission\\n';; *) ${lines};; esac; fi; printf 'DSH_END_${nonce}\\n'`)}`
}
