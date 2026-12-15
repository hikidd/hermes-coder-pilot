import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SessionStore } from '../src/client/session-store.ts'
import type { Session } from '../src/shared/contracts.ts'
const sessions: Session[] = [{ slot: 1, exists: true, title: 'recovered', paneTitle: '', command: 'fixture', attached: 0 }]
const tick = () => new Promise<void>(resolve => queueMicrotask(resolve))
test('逐 Agent 发布元数据，不等待其他目标或预览', async t => {
  const metadataB = Promise.withResolvers<void>()
  const previews = { a: Promise.withResolvers<void>(), b: Promise.withResolvers<void>() }
  const store = new SessionStore(async (_w, agent, _fresh, _signal, publish) => {
    if (agent === 'b') await metadataB.promise
    publish(sessions)
    await previews[agent as 'a' | 'b'].promise
    return [{ ...sessions[0]!, preview: agent }]
  })
  t.after(() => store.clear())
  const observed: string[] = []
  for (const agent of ['a', 'b']) store.subscribe('w', agent, () => {
    const snapshot = store.snapshot('w', agent)
    if (snapshot.sessions) observed.push(`${agent}:${snapshot.loading ? 'metadata' : snapshot.sessions[0]?.preview}`)
  })
  const a = store.refresh('w', 'a'), b = store.refresh('w', 'b')
  await tick()
  assert.deepEqual(observed, ['a:metadata'])
  assert.equal(store.snapshot('w', 'b').sessions, undefined)
  metadataB.resolve(); await tick()
  assert.deepEqual(observed, ['a:metadata', 'b:metadata'])
  previews.b.resolve(); await b
  assert.deepEqual(observed, ['a:metadata', 'b:metadata', 'b:b'])
  assert.equal(store.snapshot('w', 'a').sessions?.[0]?.preview, undefined)
  previews.a.resolve(); await a
  assert.deepEqual(observed, ['a:metadata', 'b:metadata', 'b:b', 'a:a'])
})
test('preview-only failure retains the previous screen without hiding new metadata or the failure', async t => {
  let fail = false
  const store = new SessionStore(async () => [{ ...sessions[0]!, title: fail ? 'new title' : 'old title', ...(fail ? { previewError: 'screen unavailable' } : { preview: 'last screen', directory: '/workspace/project', activityAt: 100 }) }])
  t.after(() => store.clear())
  await store.refresh('w', 'a'); fail = true; await store.refresh('w', 'a', true)
  const current = store.snapshot('w', 'a').sessions![0]!
  assert.equal(current.title, 'new title'); assert.equal(current.preview, 'last screen'); assert.equal(current.previewError, 'screen unavailable'); assert.equal(current.directory, '/workspace/project')
})
test('card failure and manual detail recovery update the SAME snapshot and clear the error immediately', async t => {
  let fail = true, calls = 0
  const store = new SessionStore(async () => { ++calls; if (fail) throw new Error('probe closed'); return sessions })
  t.after(() => store.clear())
  let card = 0, detail = 0
  const unsubscribeCard = store.subscribe('w', 'a', () => ++card); t.after(unsubscribeCard)
  await store.refresh('w', 'a')
  assert.equal(store.snapshot('w', 'a').error, 'probe closed'); assert.equal(store.snapshot('w', 'a').sessions, undefined)
  const unsubscribeDetail = store.subscribe('w', 'a', () => ++detail); t.after(unsubscribeDetail)
  await store.refresh('w', 'a')
  const beforeCard = card; fail = false; await store.refresh('w', 'a', true)
  assert.equal(store.snapshot('w', 'a').sessions, sessions); assert.equal(store.snapshot('w', 'a').error, undefined)
  assert(card > beforeCard); assert(detail > 0); assert.equal(calls, 3)
})
test('same-target concurrent views share one in-flight request and a successful short cache', async t => {
  let calls = 0; let resolve!: (sessions: Session[]) => void
  const store = new SessionStore(() => { ++calls; return new Promise<Session[]>(done => { resolve = done }) })
  t.after(() => store.clear())
  const a = store.refresh('w', 'a'), b = store.refresh('w', 'a')
  assert.equal(a, b); await tick(); assert.equal(calls, 1)
  resolve(sessions); await a; await store.refresh('w', 'a'); assert.equal(calls, 1)
})
test('failed refresh preserves last good metadata with an explicit error; next success clears it', async t => {
  let fail = false
  const store = new SessionStore(async () => { if (fail) throw new Error('offline'); return sessions })
  t.after(() => store.clear())
  await store.refresh('w', 'a'); fail = true; await store.refresh('w', 'a', true)
  assert.equal(store.snapshot('w', 'a').sessions, sessions); assert.equal(store.snapshot('w', 'a').error, 'offline')
  fail = false; await store.refresh('w', 'a', true); assert.equal(store.snapshot('w', 'a').error, undefined)
})
test('workspace/agent identity is isolated and logout aborts and discards old results', async t => {
  let resolve!: (sessions: Session[]) => void; let signal!: AbortSignal
  const store = new SessionStore((_w, _a, _fresh, input) => { signal = input; return new Promise<Session[]>(done => { resolve = done }) })
  t.after(() => store.clear())
  const old = store.refresh('w', 'a'); await tick(); store.clear(); assert(signal.aborted)
  resolve(sessions); await old
  assert.equal(store.snapshot('w', 'a').sessions, undefined); assert.equal(store.snapshot('w', 'b').sessions, undefined)
})
test('one polling timer per target pauses when hidden and stops after the last view leaves', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let calls = 0, now = 0, visible = true
  const store = new SessionStore(async () => { ++calls; return sessions }, () => visible, () => now)
  t.after(() => store.clear())
  store.setAutoRefresh(true)
  const card = store.subscribe('w', 'a', () => {}), detail = store.subscribe('w', 'a', () => {})
  await store.refresh('w', 'a'); assert.equal(calls, 1)
  now = 15_000; t.mock.timers.tick(15_000); await tick(); assert.equal(calls, 1)
  now = 30_000; t.mock.timers.tick(15_000); await store.refresh('w', 'a'); assert.equal(calls, 2)
  visible = false; now = 60_000; t.mock.timers.tick(30_000); await tick(); assert.equal(calls, 2)
  visible = true; store.resume(); await store.refresh('w', 'a'); assert.equal(calls, 3)
  card(); detail(); now = 90_000; t.mock.timers.tick(30_000); await tick(); assert.equal(calls, 3)
})
test('disabled auto refresh preserves the screen across navigation, stops timers and still permits manual refresh', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] })
  let calls = 0, now = 0
  const store = new SessionStore(async () => { ++calls; return sessions }, () => true, () => now)
  t.after(() => store.clear())
  store.setAutoRefresh(false)
  const first = store.subscribe('w', 'a', () => {}, 0)
  await store.refresh('w', 'a'); assert.equal(calls, 1)
  now = 60_000; t.mock.timers.tick(60_000); store.resume(); await tick(); assert.equal(calls, 1)
  first(); store.suspend()
  const second = store.subscribe('w', 'a', () => {}, 0); t.after(second)
  await tick(); assert.equal(calls, 1); assert.equal(store.snapshot('w', 'a').sessions, sessions)
  store.setAutoRefresh(true)
  now = 90_000; t.mock.timers.tick(30_000); await store.refresh('w', 'a'); assert.equal(calls, 2)
  store.setAutoRefresh(false)
  now = 150_000; t.mock.timers.tick(60_000); store.resume(); await tick(); assert.equal(calls, 2)
  await store.refresh('w', 'a', true); assert.equal(calls, 3)
})

test('an explicit page refresh revision bypasses the shared short cache', async t => {
  const flags: boolean[] = []
  const store = new SessionStore(async (_w, _a, fresh) => { flags.push(fresh); return sessions })
  t.after(() => store.clear())
  const first = store.subscribe('w', 'a', () => {}, 0)
  await store.refresh('w', 'a'); first()
  const next = store.subscribe('w', 'a', () => {}, 1); t.after(next)
  await store.refresh('w', 'a')
  assert.deepEqual(flags, [false, true])
})
