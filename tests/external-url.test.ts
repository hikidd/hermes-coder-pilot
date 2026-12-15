import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { openExternalUrl } from '../src/client/external-url.ts'

const url = 'https://coder.example.test/cli-auth'

function stubBrowser(t: TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const open = t.mock.fn((_url: string, _target: string, _features: string) => null)
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { open } })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  return open
}

function assertOpened(open: ReturnType<typeof stubBrowser>) {
  assert.deepEqual(open.mock.calls.map(call => call.arguments), [[url, '_blank', 'noopener,noreferrer']])
}

test('桌面宿主优先打开外链，保留方法接收者且成功后不再打开浏览器窗口', async t => {
  const open = stubBrowser(t)
  const os = {
    openExternal: t.mock.fn(async function (this: unknown, value: string) {
      assert.equal(this, os)
      assert.equal(value, url)
      return true
    }),
  }
  await openExternalUrl(url, os)
  assert.equal(os.openExternal.mock.callCount(), 1)
  assert.equal(open.mock.callCount(), 0)
})

for (const [name, openExternal] of [
  ['返回 false', async () => false],
  ['同步抛错', () => { throw new Error('宿主不可用') }],
  ['异步拒绝', async () => { throw new Error('宿主不可用') }],
] as const) {
  test(`桌面宿主${name}时回退到浏览器`, async t => {
    const open = stubBrowser(t)
    await openExternalUrl(url, { openExternal })
    assertOpened(open)
  })
}

for (const os of [undefined, {}]) {
  test(`webapp ${os ? '缺少打开方法' : '缺少 os'}时在原调用栈同步打开浏览器`, t => {
    const open = stubBrowser(t)
    const pending = openExternalUrl(url, os)
    assertOpened(open)
    return pending
  })
}
