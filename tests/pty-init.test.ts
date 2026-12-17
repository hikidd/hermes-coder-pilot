import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configDefaults, discoveryCommand } from '../src/host/session-discovery.ts'
import { legacyDiscoveryCommand } from './fixtures/legacy-discovery.ts'
import { initPacket, readInitOnce } from './fixtures/coder-init.ts'
import { startMock, AGENT, TEST_TOKEN } from './fixtures/mock-coder.ts'
import { CoderApi } from '../src/host/coder-api.ts'
import { runProbe } from '../src/host/coder-pty.ts'
const nonce = 'a'.repeat(32)
test('compact query reduces the modeled SDK initialization below 1200 bytes, not just the URL encoding', () => {
  const old = initPacket(legacyDiscoveryCommand(configDefaults(), nonce))
  const current = initPacket(discoveryCommand(configDefaults(), nonce))
  assert.equal(old.length - 2, 5239)
  assert(current.length - 2 < 1200, `Current initialization: ${current.length - 2}`)
  assert(current.length < old.length / 2)
  assert(readInitOnce(old, old.length), 'Old query is valid with a full body read')
  assert.equal(readInitOnce(old, 1200), undefined, 'Injected legal short read rejects the old large JSON before command execution')
  assert.equal(readInitOnce(current, 1200)?.Command, discoveryCommand(configDefaults(), nonce))
})
test('shorter command is a mitigation, NOT a replacement for correct upstream message framing', () => {
  const current = initPacket(discoveryCommand(configDefaults(), nonce))
  assert.equal(readInitOnce(current, 100), undefined, 'Even a short command can still be fragmented')
  assert.equal(readInitOnce(current, current.length, 1), undefined, 'The 2-byte header must also be read in full upstream')
})
test('query stays compact for maximum trusted prefix/socket and never captures pane output or sends input', () => {
  const config = configDefaults({ sessionPrefix: 'p'.repeat(60), tmuxSocket: 's'.repeat(100) })
  const command = discoveryCommand(config, nonce)
  assert(initPacket(command).length - 2 < 1400)
  assert(!command.includes('\n')); assert(!command.includes('capture-pane')); assert(!command.includes('attach-session'))
  assert(!command.includes('send-keys')); assert(!command.includes('sleep')); assert(!command.includes('cc1'))
  assert.match(command, /for slot in 1 2 3 4 5 6 7 8 9;/)
})
test('modeled init short-read yields the observed open/1000/zero-output failure before any fixture command runs', async t => {
  const mock = await startMock({ initReadChunkBytes: 1200 }); t.after(() => mock.close())
  const api = new CoderApi(mock.url, TEST_TOKEN)
  await assert.rejects(runProbe(api, AGENT, legacyDiscoveryCommand(configDefaults(), nonce), `DSH_END_${nonce}`), /未收到输出；WebSocket 1000/)
  const result = await runProbe(api, AGENT, discoveryCommand(configDefaults(), nonce), `DSH_END_${nonce}`)
  assert(result.includes(`DSH_BEGIN_${nonce}`)); assert(result.includes(`DSH_END_${nonce}`))
  assert.equal(mock.messages.length, 0)
})
