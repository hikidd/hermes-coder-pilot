import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'

// 加载实际插件入口；宿主 SDK 仅提供注册时所需的公共接口。
test('插件注册页面和侧栏入口，卸载时清理注入样式', async () => {
  const result = await build({
    entryPoints: [new URL('../src/client/index.tsx', import.meta.url).pathname],
    bundle: true, write: false, platform: 'node', format: 'esm', jsx: 'automatic',
    loader: { '.css': 'text' },
    plugins: [{
      name: 'host-sdk',
      setup(builder) {
        builder.onResolve({ filter: /^@hermes\/plugin-sdk$/ }, () => ({ path: 'sdk', namespace: 'fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
          contents: `export const ROUTES_AREA = 'routes', SIDEBAR_NAV_AREA = 'sidebar-nav';
            export const host = {state: {profile: {get: () => 'default', subscribe: () => () => {}}}};
            export const useValue = store => store.get(); export const useTheme = () => ({renderedMode: 'light'});`,
        }))
      },
    }],
  })
  const plugin = (await import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0]!.text).toString('base64')}`)).default
  const previous = globalThis.document
  let appended: { dataset: Record<string, string>; textContent: string; remove(): void } | undefined
  let removed = false
  Object.assign(globalThis, { document: {
    createElement: () => ({ dataset: {}, textContent: '', remove: () => { removed = true } }),
    head: { append: (style: typeof appended) => { appended = style } },
  } })
  try {
    const contributions: Array<{ id: string; area: string; data: unknown; render?: () => unknown }> = []
    const cleanups: Array<() => void> = []
    plugin.register({
      rest: async () => ({}),
      registerMany: (values: typeof contributions) => { contributions.push(...values); return () => {} },
      onDispose: (cleanup: () => void) => { cleanups.push(cleanup) },
    })
    assert.equal(plugin.id, 'coder-pilot')
    assert.equal(plugin.name, 'CoderPilot')
    assert.notEqual(plugin.defaultEnabled, false)
    const route = contributions.find(value => value.area === 'routes')
    const nav = contributions.find(value => value.area === 'sidebar-nav')
    assert.deepEqual(route?.data, { path: '/coder-pilot' })
    assert.equal(typeof route?.render, 'function')
    assert.deepEqual(nav?.data, { path: '/coder-pilot', label: 'CoderPilot', codicon: 'terminal' })
    assert.equal(appended?.dataset.hermesCoder, '')
    assert.match(appended?.textContent ?? '', /@scope \(\.dc-root\)/)
    for (const cleanup of cleanups) cleanup()
    assert.equal(removed, true)
  } finally {
    Object.assign(globalThis, { document: previous })
  }
})
