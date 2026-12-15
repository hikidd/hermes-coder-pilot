import type { Session } from '../shared/contracts.ts'
import { sessionTitle } from './session-title.ts'
import { WorkbenchIcon as Icon } from './WorkbenchIcon.tsx'
const icons = { ready: 'check', busy: 'activity', attention: 'bell', error: 'alert', unknown: 'terminal' } as const

export function SessionTitle({ session }: { session: Pick<Session, 'slot' | 'title' | 'paneTitle'> }) {
  const title = sessionTitle(session)
  return <span className="dc-session-title"><span className={`dc-session-title-icon dc-title-${title.mark}`} role="img" aria-label={title.label} title={title.label}><Icon name={icons[title.mark]}/></span><span className="dc-ws-title" title={title.text}>{title.text}</span></span>
}
