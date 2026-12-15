import { test } from 'node:test'
import assert from 'node:assert/strict'
import { requestPool } from '../src/client/request-pool.ts'
test('probe queue bounds concurrent agents and cancels queued targets before any request', async () => {
  const run = requestPool(2), signal = new AbortController(), cancelled = new AbortController()
  const releases: (() => void)[] = []; let active = 0, peak = 0, executed = 0
  const work = async () => { ++executed; peak = Math.max(peak, ++active); await new Promise<void>(resolve => releases.push(resolve)); --active; return executed }
  const first = run(signal.signal, work), second = run(signal.signal, work)
  const aborting = run(cancelled.signal, work); const rejected = assert.rejects(aborting, /Aborted/)
  const fourth = run(signal.signal, work)
  await new Promise(resolve => setImmediate(resolve)); assert.equal(executed, 2)
  cancelled.abort(); await rejected
  releases.shift()!(); await first
  await new Promise(resolve => setImmediate(resolve)); assert.equal(executed, 3)
  releases.shift()!(); releases.shift()!(); await Promise.all([second, fourth])
  assert.equal(peak, 2)
})
