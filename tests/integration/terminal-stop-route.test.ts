import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRoutes } from '../../src/host/routes.ts'
import { ROUTES } from '../../src/shared/contracts.ts'
import { controlContext, target } from '../fixtures/control-context.ts'

test('真实隔离 tmux：面板结束接口只关闭当前会话，重复请求不再执行', { skip: process.platform === 'win32', timeout: 20_000 }, async t => {
  const socket = `dsh-panel-stop-${randomUUID()}`
  const tmux = (...args: string[]) => execFileSync('tmux', ['-L', socket, ...args], { encoding: 'utf8' }).trim()
  for (const name of ['claude-1', 'claude-2']) tmux('new-session', '-d', '-s', name, 'sleep 600')
  t.after(() => { try { tmux('kill-server') } catch {} })
  const otherPid = tmux('display-message', '-p', '-t', '=claude-2:', '#{pane_pid}')
  const c = await controlContext({ tmuxSocket: socket }, true); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  const stop = () => route.fetch(new Request(`http://dsh${ROUTES.stop}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...target, id: c.ui.id, requestId: 'real-panel-stop' }) }))
  const response = await stop(), result = await response.json()
  assert.equal(response.status, 200); assert.equal(result.sessionState, 'stopped'); assert.equal(result.delivery, 'sent')
  assert.throws(() => tmux('has-session', '-t', '=claude-1'))
  assert.equal(tmux('display-message', '-p', '-t', '=claude-2:', '#{pane_pid}'), otherPid)
  assert.deepEqual(await (await stop()).json(), result)
  assert.equal(c.mock.commands.filter(command => command.includes('kill-session')).length, 1)
  assert(!c.mock.messages.some(frame => frame.data))
})
