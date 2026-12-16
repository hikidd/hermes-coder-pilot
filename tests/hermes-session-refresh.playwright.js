async page => {
  const origin = await page.evaluate(() => location.origin)
  const results = [], errors = []
  page.on('pageerror', error => errors.push(error.message))
  const check = (condition, name) => { if (!condition) throw new Error(name); results.push(name) }
  const makeGate = () => { let release; const pending = new Promise(resolve => { release = resolve }); return { pending, release } }
  const metadata = { a: makeGate(), b: makeGate() }, previews = { a: makeGate(), b: makeGate() }
  const auth = { authenticated: true, url: 'https://coder.fixture.invalid/isolated-workspace', user: { id: 'test-user' }, terminals: true, terminalTransport: 'snapshot' }
  const workspace = { id: 'workspace', name: 'terminal-lab', owner: 'fixture', template: 'linux', status: 'running', healthy: true, build: 1, agents: ['a', 'b'].map(id => ({ id, name: `Agent ${id}`, status: 'connected', os: 'linux' })) }
  const routes = /\/api\/plugins\/coder-pilot\/(state|workspaces|workspace\/operation|sessions|previews)(?:\?|$)/
  let workspaceRequests = 0
  const intercept = async route => {
    const url = new URL(route.request().url()), action = url.pathname.split('/').at(-1), agent = url.searchParams.get('agentId')
    if (action === 'state') return route.fulfill({ json: auth })
    if (action === 'operation') return route.fulfill({ json: {} })
    if (action === 'workspaces') {
      workspaceRequests++
      return route.fulfill({ json: { workspaces: [workspace], count: 1, limit: 10, offset: 0 } })
    }
    if (action === 'sessions') {
      await metadata[agent].pending
      return route.fulfill({ json: [{ slot: 1, exists: true, title: `会话 ${agent}`, paneTitle: '', command: 'fixture', attached: 0 }] })
    }
    await previews[agent].pending
    return route.fulfill({ json: [{ slot: 1, text: `输出 ${agent}`, directory: '/fixture' }] })
  }
  await page.route(routes, intercept)
  try {
    await page.goto(origin)
    const card = agent => page.getByRole('article').filter({ has: page.getByRole('heading', { name: `会话 ${agent}`, exact: true }) })
    const waitForPreview = agent => page.waitForRequest(request => { const url = new URL(request.url()); return url.pathname.endsWith('/previews') && url.searchParams.get('agentId') === agent }, { timeout: 5000 })
    await Promise.all([waitForPreview('a'), card('a').getByText('正在读取输出快照…', { exact: true }).waitFor({ timeout: 5000 }), metadata.a.release()])
    check(await card('b').count() === 0, '只放行 A 的元数据时，A 已显示且只有 A')
    await Promise.all([waitForPreview('b'), card('b').getByText('正在读取输出快照…', { exact: true }).waitFor({ timeout: 5000 }), metadata.b.release()])
    check(await page.getByRole('article').count() === 2 && await page.getByText('正在读取输出快照…', { exact: true }).count() === 2, '两个预览均挂起时，两张卡片已分别显示')
    previews.b.release()
    await card('b').getByText('输出 b', { exact: true }).waitFor()
    check(await card('a').getByText('正在读取输出快照…').isVisible(), 'B 的预览先完成，A 卡片仍可见且继续等待预览')
    previews.a.release()
    await card('a').getByText('输出 a', { exact: true }).waitFor()
    check(await page.getByRole('article').count() === 2, 'A 预览补齐且卡片未重复')

    const filters = page.getByRole('group', { name: '按会话状态筛选' })
    const all = filters.getByRole('button', { name: /^全部会话/ })
    const attention = filters.getByRole('button', { name: /^需要关注/ })
    check(await filters.getByRole('button').count() === 4 && await all.getAttribute('aria-pressed') === 'true', '四项会话筛选默认选中全部会话')
    await attention.press('Enter')
    check(await attention.getAttribute('aria-pressed') === 'true' && await page.getByRole('article').count() === 0, '键盘选中需要关注并筛选会话')
    await all.click()
    check(await page.getByRole('article').count() === 2, '切回全部会话恢复两张卡片')

    const refresh = page.getByRole('button', { name: '刷新', exact: true })
    check(await refresh.count() === 1 && await page.locator('.dc-board-sort-actions').getByRole('button', { name: '刷新', exact: true }).count() === 1, '会话视图只在排序旁显示刷新')
    for (const width of [1280, 800, 375, 320]) {
      await page.setViewportSize({ width, height: 800 })
      const layout = await page.evaluate(() => {
        const rect = selector => document.querySelector(selector).getBoundingClientRect()
        const bar = document.querySelector('.dc-topbar'), tools = rect('.dc-header-tools'), identity = rect('.dc-topbar-identity')
        const bounds = bar.getBoundingClientRect(), styles = getComputedStyle(bar)
        const buttons = [...bar.querySelectorAll('button')].map(button => button.getBoundingClientRect())
        const intersects = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
        const right = rect('.dc-board-view-actions'), toolbar = rect('.dc-board-toolbar')
        return {
          left: Math.abs(tools.left - (tools.top >= identity.bottom ? bounds.left + parseFloat(styles.paddingLeft) : identity.right + parseFloat(styles.columnGap))) < 2,
          fits: buttons.every((button, i) => button.left >= bounds.left && button.right <= bounds.right && !intersects(button, identity) && buttons.slice(0, i).every(other => !intersects(button, other))),
          layoutRight: Math.abs(right.right - toolbar.right) < 2,
          rootScroll: document.querySelector('.dc-workbench').scrollWidth <= document.querySelector('.dc-workbench').clientWidth + 1,
          headerLabels: [...bar.querySelectorAll('button')].map(button => button.getAttribute('aria-label') || button.textContent.trim()),
        }
      })
      check(layout.left && layout.fits && layout.rootScroll, `${width}px 顶栏控件靠左、不重叠且页面无横向溢出`)
      check(layout.layoutRight, `${width}px 卡片和列表控件靠右`)
      check(layout.headerLabels.join('|') === '选择界面主题|退出登录|自动刷新', `${width}px 插件顶栏只包含插件自己的控件`)
    }
    const workspaceButton = page.getByRole('button', { name: /^工作区/ })
    await workspaceButton.click()
    check(await workspaceButton.getAttribute('aria-pressed') === 'true' && await filters.locator('[aria-pressed="true"]').count() === 0, '独立工作区入口与会话筛选互斥选中')
    check(await refresh.count() === 1 && await page.locator('.dc-board-view-actions').getByRole('button', { name: '刷新', exact: true }).count() === 1, '工作区视图保留原刷新入口')
    check(await page.getByRole('button', { name: '列表视图', exact: true }).count() === 0, '工作区视图使用自己的控件')
    const reloaded = page.waitForResponse(response => /\/workspaces\?/.test(response.url()) && response.ok())
    await refresh.click(); await reloaded
    check(workspaceRequests >= 2, '工作区刷新重新请求工作区数据')
    check(errors.length === 0, '无未处理的页面异常')
    return { passed: results.length, results, pageErrors: errors }
  } finally {
    for (const gate of [...Object.values(metadata), ...Object.values(previews)]) gate.release()
    await page.unroute(routes, intercept)
  }
}
