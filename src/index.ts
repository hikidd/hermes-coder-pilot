import { Auth } from './host/auth.ts'
import { FileCredentialStore } from './host/credential-store.ts'
import { createRoutes } from './host/routes.ts'
import { configDefaults, type TerminalConfig } from './host/session-discovery.ts'
import { TerminalBroker } from './host/terminal-broker.ts'
import { SessionControl } from './host/session-control.ts'

export const name = 'coder-pilot'
export function createContext(stateDir: string, context: string, input: Partial<TerminalConfig> = {}) {
  const config = configDefaults(input)
  const auth = new Auth(new FileCredentialStore(stateDir, context), config)
  const broker = new TerminalBroker(auth, config)
  const control = new SessionControl(auth, broker)
  const routes = createRoutes(auth, broker, control)
  return { auth, broker, control, routes, dispose() { control.dispose(); broker.dispose(); auth.dispose() } }
}
