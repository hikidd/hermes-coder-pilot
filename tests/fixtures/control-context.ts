import type { Target } from '../../src/shared/contracts.ts'
import type { TerminalConfig } from '../../src/host/session-discovery.ts'
import { configDefaults } from '../../src/host/session-discovery.ts'
import { Auth } from '../../src/host/auth.ts'
import { TerminalBroker } from '../../src/host/terminal-broker.ts'
import { SessionControl } from '../../src/host/session-control.ts'
import { startMock, WORKSPACE, AGENT, TEST_TOKEN } from './mock-coder.ts'
export const target = { workspaceId: WORKSPACE, agentId: AGENT, slot: 1 as const }
export const owner = 'dsh-conversation-one'
export const signal = () => new AbortController().signal
export async function controlContext(input: Partial<TerminalConfig> = {}, realPty = false, options: Parameters<typeof startMock>[0] = {}, start = false, initialTarget: Target = target) {
  const mock = await startMock({ ...options, realPty }); const config = configDefaults(input)
  const auth = new Auth({ read: async () => undefined, write: async () => {}, delete: async () => {} }, config)
  await auth.ready; await auth.login(mock.url, TEST_TOKEN, false)
  const broker = new TerminalBroker(auth, config); const control = new SessionControl(auth, broker)
  const ui = await broker.open(initialTarget, false, start, 100, 30)
  let seq = 0
  return {
    mock, auth, broker, control, ui,
    input: (data: string) => broker.action({ id: ui.id, seq: ++seq, action: 'input', data }),
    close: async () => { control.dispose(); broker.dispose(); auth.dispose(); await new Promise(resolve => setTimeout(resolve, 50)); await mock.close() },
  }
}
