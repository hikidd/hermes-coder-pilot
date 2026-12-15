import { host, ROUTES_AREA, SIDEBAR_NAV_AREA, useValue, type HermesPlugin } from '@hermes/plugin-sdk'
import { CoderPanel } from './CoderPanel.tsx'
import { setRest } from './api.ts'
import styles from './styles.css'
import workbenchStyles from './workbench.css'
import sessionBoardStyles from './session-board.css'
import xtermStyles from '@xterm/xterm/css/xterm.css'

function CoderPage() {
  const profile = useValue(host.state.profile)
  return <CoderPanel key={profile} profile={profile}/>
}

const plugin: HermesPlugin = {
  id: 'coder-pilot',
  name: 'CoderPilot',
  register(ctx) {
    setRest(ctx.rest, () => host.state.profile.get())
    const style = document.createElement('style')
    style.dataset.hermesCoder = ''
    style.textContent = styles + workbenchStyles + sessionBoardStyles + '\n@scope (.dc-root) {\n' + xtermStyles + '\n}'
    document.head.append(style)
    ctx.onDispose(() => { style.remove(); setRest(undefined) })
    ctx.registerMany([
      { id: 'page', area: ROUTES_AREA, data: { path: '/coder-pilot' }, render: () => <CoderPage/> },
      { id: 'nav', area: SIDEBAR_NAV_AREA, order: 30, data: { path: '/coder-pilot', label: 'CoderPilot', codicon: 'terminal' } },
    ])
  },
}
export default plugin
