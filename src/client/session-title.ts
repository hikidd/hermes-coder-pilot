import type { Session } from '../shared/contracts.ts'

export type SessionTitleMark = 'ready' | 'busy' | 'attention' | 'error' | 'unknown'
export interface SessionTitlePresentation { text: string; mark: SessionTitleMark; label: string }
const marks: Record<string, SessionTitleMark> = {
  '✅': 'ready', '☑': 'ready', '✔': 'ready', '✓': 'ready', '🟢': 'ready',
  '⏳': 'busy', '⌛': 'busy', '✳': 'busy', '✱': 'busy', '✻': 'busy', '✽': 'busy', '✶': 'busy', '✢': 'busy', '✴': 'busy', '✹': 'busy', '🔵': 'busy',
  '⏸': 'attention', '❓': 'attention', '❔': 'attention', '⚠': 'attention', '🔔': 'attention', '🟡': 'attention',
  '❌': 'error', '✖': 'error', '⛔': 'error', '🛑': 'error', '🔴': 'error',
}
const labels: Record<SessionTitleMark, string> = { ready: '标题标记：就绪', busy: '标题标记：处理中', attention: '标题标记：需关注', error: '标题标记：异常', unknown: '会话' }

export function compareSessionPriority(a: Pick<Session, 'slot' | 'title' | 'paneTitle' | 'activityAt'>, b: Pick<Session, 'slot' | 'title' | 'paneTitle' | 'activityAt'>): number {
  const rank: Record<SessionTitleMark, number> = { attention: 0, error: 0, busy: 1, ready: 2, unknown: 3 }
  return rank[sessionTitle(a).mark] - rank[sessionTitle(b).mark] || (b.activityAt ?? 0) - (a.activityAt ?? 0)
}

/** Presentation only: title markers are supplied by tmux, not task/approval telemetry. */
export function sessionTitle(session: Pick<Session, 'slot' | 'title' | 'paneTitle'>): SessionTitlePresentation {
  const parse = (raw: string) => {
    let text = raw.trim()
    let mark: SessionTitleMark = 'unknown'
    for (const [prefix, value] of Object.entries(marks)) {
      if (!text.startsWith(prefix)) continue
      mark = value
      text = text.slice(prefix.length).replace(/^️?\s*(?:\|\s*)?/u, '')
      break
    }
    // Only remove the launcher slot prefix when it matches this actual slot.
    text = text.replace(new RegExp(`^(?:cc)?${session.slot}\\s*\\|\\s*`, 'i'), '').trim()
    return { text, mark }
  }
  const primary = parse(session.title)
  const fallback = primary.text ? primary : parse(session.paneTitle)
  const mark = primary.mark !== 'unknown' ? primary.mark : fallback.mark
  return { text: fallback.text || '未命名会话', mark, label: labels[mark] }
}
