import React from 'react'
import { createRoot } from 'react-dom/client'
export const { createContext, createElement, useContext, useEffect, useLayoutEffect, useId, useRef,
  useState, useCallback, useMemo, useReducer, useSyncExternalStore, memo, forwardRef } = React
export { jsx, jsxs, Fragment } from 'react/jsx-runtime'
export default React

function atom(initial) {
  let value = initial
  const listeners = new Set()
  return { get: () => value, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn) },
    set: next => { value = next; for (const fn of listeners) fn() } }
}
const profile = atom('default'), theme = atom('light')
const useValue = store => useSyncExternalStore(store.subscribe, store.get, store.get)
export const SDK = {
  ROUTES_AREA: 'routes', SIDEBAR_NAV_AREA: 'sidebar-nav',
  host: { state: { profile } }, useValue,
  useTheme: () => ({ renderedMode: useValue(theme) }),
}
const cleanups = [], contributions = []
const fixtureRoot = document.getElementById('fixture-root')
if (new URLSearchParams(location.search).get('shell') === '1') {
  // 合成侧栏用于隔离测试，不代表真实 Hermes 布局。
  const shell = document.createElement('div')
  shell.dataset.fixtureShell = ''
  shell.style.cssText = 'display:flex;width:100%;height:calc(100% - 32px);min-width:0'
  const sidebar = document.createElement('aside')
  sidebar.dataset.fixtureSidebar = ''
  sidebar.style.cssText = 'flex:0 0 240px;box-sizing:border-box;padding:16px'
  sidebar.innerHTML = '<button type="button">新建会话 <span>⌃⌘N</span></button><input aria-label="模拟宿主搜索" placeholder="搜索会话">'
  const content = document.createElement('main')
  content.dataset.fixtureContent = ''
  content.style.cssText = 'flex:1 1 0;min-width:0;min-height:0;overflow:hidden'
  fixtureRoot.replaceWith(shell)
  shell.append(sidebar, content)
  content.append(fixtureRoot)
  fixtureRoot.style.cssText = 'height:100%;width:100%;min-width:0'
}
const root = createRoot(fixtureRoot)
async function mount() {
const params = new URLSearchParams(location.search)
if (params.get('baseline') === '1') {
  const routes = {
    'coder.state': 'state', 'coder.login': 'login', 'coder.logout': 'logout',
    'coder.workspaces': 'workspaces', 'coder.workspace': 'workspace',
    'coder.workspace.action': 'workspace/action', 'coder.workspace.operation': 'workspace/operation',
    'coder.sessions': 'sessions', 'coder.sessions.previews': 'previews',
    'coder.terminal.open': 'terminal/open', 'coder.terminal.stream': 'terminal/stream',
    'coder.terminal.action': 'terminal/action', 'coder.terminal.close': 'terminal/close',
  }
  window.__DSH_TRANSPORT__ = { fetch: (input, init) => {
    const url = new URL(String(input), location.origin)
    const suffix = routes[url.pathname.replace(/^\/?api\//, '')]
    if (!suffix) throw new Error('未知基线路由')
    return fetch(`/api/plugins/coder-pilot/${suffix}${url.search}`, init)
  } }
  const entry = new URL('/baseline.js', location.origin).href
  const { default: Baseline } = await import(entry)
  root.render(<Baseline/>)
} else {
  const entry = new URL('/plugin.js', location.origin).href
  const { default: plugin } = await import(entry)
  plugin.register({
    registerMany: values => { contributions.push(...values); return () => {} },
    register: value => { contributions.push(value); return () => {} },
    onDispose: cleanup => cleanups.push(cleanup),
    rest: async (path, options = {}) => {
      const url = new URL('/api/plugins/coder-pilot' + path, location.origin)
      url.searchParams.set('profile', profile.get())
      const response = await fetch(url, { method: options.method, credentials: 'same-origin',
        headers: options.body === undefined ? undefined : { 'Content-Type': 'application/json' },
        body: options.body === undefined ? undefined : JSON.stringify(options.body) })
      if (!response.ok) throw new Error(`${response.status}: ${await response.text()}`)
      return response.json()
    },
  })
  const page = contributions.find(value => value.area === SDK.ROUTES_AREA)
  if (!page?.render) throw new Error('插件未注册页面')
  root.render(page.render())
}
}
void mount().catch(error => { console.error(error); root.render(<pre role="alert">{String(error)}</pre>) })
document.getElementById('fixture-profile').addEventListener('change', event => profile.set(event.target.value))
document.getElementById('fixture-host-theme').addEventListener('change', event => {
  const mode = event.target.value
  document.documentElement.classList.toggle('dark', mode === 'dark')
  theme.set(mode)
})
let disposed = false
function dispose() {
  if (disposed) return
  disposed = true
  root.unmount()
  for (const cleanup of cleanups.reverse()) cleanup()
}
window.addEventListener('pagehide', dispose, { once: true })
window.__HERMES_CODER_FIXTURE__ = { profile, theme, contributions, dispose }
