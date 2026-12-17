import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRoutes } from '../src/host/routes.ts'
import { ROUTES } from '../src/shared/contracts.ts'
import { controlContext, owner, signal, target } from './fixtures/control-context.ts'

function post(route: ReturnType<typeof createRoutes>[number], body: object) {
  return route.fetch(new Request(`http://dsh${ROUTES.stop}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
}
test('面板结束接口复用结束逻辑与去重账本，重复确认只执行一次且关闭模型旧视图', async t => {
  const c = await controlContext(); t.after(c.close)
  await c.control.read(owner, target, undefined, 16384, 0, signal())
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  assert.deepEqual(route.methods, ['POST'])
  const args = { ...target, id: c.ui.id, requestId: 'panel-stop-request' }
  const [first, second] = await Promise.all([post(route, args), post(route, args)])
  const result = await first.json()
  assert.equal(first.status, 200); assert.equal(second.status, 200)
  assert.equal(result.sessionState, 'stopped'); assert.equal(result.delivery, 'sent')
  assert.deepEqual(await second.json(), result)
  assert.equal(c.mock.commands.filter(command => command.includes('kill-session')).length, 1)
  assert.deepEqual(await (await post(route, args)).json(), result, '视图释放后相同请求仍可取得缓存结果')
  assert.equal((await c.control.sessions(target.workspaceId, target.agentId, signal())).sessions[0]?.exists, false)
  const restarted = await c.control.start(owner, target, signal())
  assert(restarted.connected)
  await post(route, args)
  assert.equal((await c.control.sessions(target.workspaceId, target.agentId, signal())).sessions[0]?.exists, true)
})
test('面板正常结束读取最新视口并去重，视图关闭后重试不重发', async t => {
  const c = await controlContext(); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  const args = { ...target, id: c.ui.id, requestId: 'panel-graceful-stop', mode: 'graceful' }
  const [first, second] = await Promise.all([post(route, args), post(route, args)])
  const result = await first.json()
  assert.equal(first.status, 200); assert.equal(result.delivery, 'sent'); assert.equal(result.sessionState, 'stopped')
  assert.deepEqual(await second.json(), result)
  assert.deepEqual(await (await post(route, args)).json(), result)
  assert.equal(c.mock.messages.filter(frame => frame.data === '/exit\r').length, 1)
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
  assert.equal((await post(route, { ...args, mode: 'force' })).status, 409)
})
test('面板正常结束拒绝菜单以及非法模式', async t => {
  const c = await controlContext(); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  await c.input('confirm\r')
  let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const until = Date.now() + 3000
  while (page.input.kind !== 'menu' && Date.now() < until) {
    await c.control.read(owner, target, page.nextCursor, 16384, 500, signal())
    page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  }
  assert.equal(page.input.kind, 'menu')
  const result = await (await post(route, { ...target, id: c.ui.id, requestId: 'panel-menu-stop', mode: 'graceful' })).json()
  assert.equal(result.delivery, 'not_sent'); assert.equal(result.code, 'input_not_ready')
  for (const mode of ['restart', null, true]) {
    const response = await post(route, { ...target, id: c.ui.id, requestId: 'panel-invalid-mode', mode })
    assert.equal(response.status, 400); assert.equal((await response.json()).error.code, 'invalid_stop_mode')
  }
  assert(!c.mock.messages.some(frame => frame.data === '/exit\r'))
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
})
test('面板正常结束拒绝运行中的终端', async t => {
  const c = await controlContext(); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  await c.input('long\r')
  let page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  const until = Date.now() + 3000
  while (page.input.kind !== 'busy' && Date.now() < until) {
    await c.control.read(owner, target, page.nextCursor, 16384, 500, signal())
    page = await c.control.read(owner, target, undefined, 16384, 0, signal())
  }
  assert.equal(page.input.kind, 'busy')
  const result = await (await post(route, { ...target, id: c.ui.id, requestId: 'panel-busy-stop', mode: 'graceful' })).json()
  assert.equal(result.delivery, 'not_sent'); assert.equal(result.code, 'input_not_ready')
  assert(!c.mock.messages.some(frame => frame.data === '/exit\r'))
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
})
test('面板正常结束的观察在其他入口输入后失效', async t => {
  const c = await controlContext(); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  const original = c.broker.stop.bind(c.broker)
  t.mock.method(c.broker, 'stop', async (...args: Parameters<typeof c.broker.stop>) => {
    await c.input('status\r')
    return original(...args)
  })
  const result = await (await post(route, { ...target, id: c.ui.id, requestId: 'panel-stale-stop', mode: 'graceful' })).json()
  assert.equal(result.delivery, 'not_sent'); assert.equal(result.code, 'stale_output')
  assert(!c.mock.messages.some(frame => frame.data === '/exit\r'))
})
test('面板结束接口拒绝只读、模型视图、伪造目标和无效句柄', async t => {
  const c = await controlContext(); t.after(c.close)
  const route = createRoutes(c.auth, c.broker, c.control).find(route => route.path === ROUTES.stop)!
  const readonly = await c.broker.open(target, true, false, 100, 30)
  const model = await c.broker.open(target, true, false, 100, 30, owner)
  for (const [index, args] of [
    { ...target, id: readonly.id },
    { ...target, id: model.id },
    { ...target, slot: 2, id: c.ui.id },
    { ...target, id: '77777777-7777-4777-8777-777777777777' },
  ].entries()) {
    const response = await post(route, { ...args, requestId: `invalid-panel-${index}` })
    const result = await response.json()
    assert.equal(result.delivery, 'not_sent'); assert.equal(result.sessionState, 'unknown')
    assert(['readonly', 'wrong_target', 'terminal_gone'].includes(result.code), JSON.stringify(result))
  }
  const gracefulReadonly = await (await post(route, { ...target, id: readonly.id, requestId: 'readonly-graceful', mode: 'graceful' })).json()
  assert.equal(gracefulReadonly.delivery, 'not_sent'); assert.equal(gracefulReadonly.code, 'readonly')
  assert(!c.mock.commands.some(command => command.includes('kill-session')))
  assert.equal((await post(route, { ...target, id: c.ui.id })).status, 400)
  assert.equal((await post(route, { ...target, id: c.ui.id, requestId: 123456789 })).status, 400)
  const bad = await post(route, { ...target, slot: 10, id: c.ui.id, requestId: 'invalid-panel-slot' })
  assert.equal(bad.status, 400)
  await c.auth.logout()
  assert.equal((await post(route, { ...target, id: c.ui.id, requestId: 'logged-out-panel' })).status, 401)
})
