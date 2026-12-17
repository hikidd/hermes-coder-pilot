async page => {
  const origin = await page.evaluate(() => location.origin)
  const results = [], errors = []
  const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const requestId = name => `browser-${name}-${runId}`
  page.on('pageerror', error => errors.push(error.message))
  const check = (condition, name) => { if (!condition) throw new Error(name); results.push(name) }
  const config = await (await page.request.get(origin + '/__fixture/bootstrap')).json()
  const target = { workspaceId: config.workspaceId, agentId: config.agentId, slot: 1 }
  const tool = async (name, args = {}, conversation = 'fixture-conversation-one') => {
    const response = await page.request.post(origin + '/__fixture/tools/' + name, { data: { ...args, __conversation: conversation } })
    if (!response.ok()) throw new Error(`夹具工具入口失败 ${name}: ${response.status()}`)
    return response.json()
  }
  const login = async () => {
    await page.getByLabel('Coder 服务地址').fill(config.url)
    await page.locator('input[type=password]').fill(config.token)
    await page.getByRole('button', { name: /连接工作区/ }).click()
    await page.getByRole('heading', { name: '工作指挥台', exact: true }).waitFor()
  }
  await page.evaluate(() => localStorage.removeItem('hermes-coder.theme'))
  await page.goto(origin)
  await page.getByRole('region', { name: 'CoderPilot 工作指挥台' }).waitFor()
  await page.locator('.dc-login input[type=url], .dc-account button').first().waitFor()
  if (await page.getByRole('button', { name: '退出登录', exact: true }).count()) {
    await page.getByRole('button', { name: '退出登录', exact: true }).click()
  }
  await page.getByLabel('Coder 服务地址').waitFor()
  await login()
  const restored = await tool('coder_start_session', target)
  check(restored.session?.exists === true, '准备会话槽位')
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await page.getByRole('button', { name: '打开会话：终端交互验证', exact: true }).waitFor()
  check(await page.locator('.dc-board-metric').count() === 5, '五个统计入口')
  check(await page.getByRole('article').count() === 1, '合成会话卡片')
  await page.getByRole('button', { name: '列表视图', exact: true }).click()
  check(await page.getByRole('button', { name: '列表视图', exact: true }).getAttribute('aria-pressed') === 'true', '列表视图切换')
  await page.getByRole('button', { name: '卡片视图', exact: true }).click()
  await page.getByRole('combobox', { name: '会话分组', exact: true }).selectOption({ label: '按工作区分组' })
  check((await page.getByRole('combobox', { name: '会话分组', exact: true }).inputValue()) !== 'none', '工作区分组')
  await page.getByRole('combobox', { name: '按工作区筛选', exact: true }).selectOption({ label: 'terminal-lab' })
  check(await page.getByRole('article').count() === 1, '工作区筛选')
  await page.getByRole('combobox', { name: '按工作区筛选', exact: true }).selectOption({ label: '所有工作区' })
  await page.getByRole('combobox', { name: '会话分组', exact: true }).selectOption({ label: '不分组' })

  await page.getByRole('combobox', { name: '宿主主题', exact: true }).selectOption('dark')
  await page.waitForFunction(() => document.querySelector('.dc-workbench')?.dataset.coderTheme === 'dark')
  check(true, '跟随宿主暗色主题')
  await page.getByRole('button', { name: '选择界面主题', exact: true }).click()
  await page.getByRole('button', { name: '亮色主题', exact: true }).click()
  check(await page.locator('.dc-workbench').getAttribute('data-coder-theme') === 'light', '手动主题覆盖宿主')

  const workspaces = await tool('coder_list_workspaces')
  check(workspaces.workspaces?.length === 3, '原生工具列出工作区')
  const sessions = await tool('coder_list_sessions', { workspaceId: target.workspaceId, agentId: target.agentId })
  check(sessions.sessions?.length === 9 && sessions.sessions[8]?.slot === 9, '原生工具列出九个槽位')
  const started = await tool('coder_start_session', target)
  check(started.session?.exists === true && started.session.slot === 1, '原生工具复用指定已有槽位')

  await page.getByRole('button', { name: '打开会话：终端交互验证', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '会话控制台', exact: true })
  await dialog.waitFor()
  await page.waitForFunction(() => document.querySelector('.dc-terminal-connection')?.textContent?.includes('已连接'))
  check(await dialog.locator('.xterm').count() === 1, '真实 xterm 终端挂载与连接')
  const terminalFont = await dialog.locator('.xterm-rows').evaluate(node => {
    const style = getComputedStyle(node)
    const families = style.fontFamily.split(',').map(value => value.trim().replaceAll('"', ''))
    const canvas = document.createElement('canvas'), context = canvas.getContext('2d')
    context.font = `${style.fontSize} ${style.fontFamily}`
    return { families, narrowWidth: context.measureText('iiii').width, wideWidth: context.measureText('WWWW').width }
  })
  check(JSON.stringify(terminalFont.families.slice(0, 5)) === JSON.stringify(['ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas']) && terminalFont.families.includes('PingFang SC') && terminalFont.families.at(-1) === 'monospace' && !terminalFont.families.includes('sans-serif'), '实际 xterm 保留 macOS 与中文等宽回退，不拼入普通界面字体')
  check(terminalFont.narrowWidth > 0 && Math.abs(terminalFont.narrowWidth - terminalFont.wideWidth) < 0.1, '当前浏览器实际终端字体保持 ASCII 等宽')
  const readStable = async (conversation = 'fixture-conversation-one', previousCursor) => {
    let lastCursor, stable = 0
    for (let attempt = 0; attempt < 50; attempt++) {
      const output = await tool('coder_read_output', { ...target, maxBytes: 16384 }, conversation)
      const cursor = output.inputCursor ?? output.nextCursor
      if (output.inputReady && output.text?.includes('fixture>') && cursor && (!previousCursor || cursor !== previousCursor)) {
        stable = cursor === lastCursor ? stable + 1 : 0
        if (stable >= 2) return output
      } else stable = 0
      lastCursor = cursor
      await page.waitForTimeout(150)
    }
    throw new Error('等待终端稳定空输入框超时')
  }
  const manualStatus = async () => {
    await dialog.locator('.xterm-helper-textarea').focus()
    await page.keyboard.type('status')
    const response = page.waitForResponse(response => response.url().includes('/terminal/action') && response.request().method() === 'POST' && response.request().postDataJSON()?.action === 'input' && response.request().postDataJSON()?.data === '\r')
    await page.keyboard.press('Enter')
    if (!(await response).ok()) throw new Error('终端回车操作失败')
  }
  await manualStatus()
  let screen = await readStable()
  check(screen.text?.includes('Session identity: fixture-01'), 'PTY 输出经 Node/Python/浏览器链路可读')
  check(screen.control?.hermesAllowed === true, 'Hermes 对话默认共享输入')
  check(await dialog.getByRole('button', { name: '允许 Hermes 控制', exact: true }).count() === 0, '无需人工交接控制权')
  const deliveryArgs = { ...target, task: 'status', cursor: screen.inputCursor ?? screen.nextCursor, requestId: requestId('delivery') }
  const sent = await tool('coder_send_task', deliveryArgs)
  check(sent.delivery === 'sent', '第一个合法对话直接投递')
  const duplicate = await tool('coder_send_task', deliveryArgs)
  check(JSON.stringify(duplicate) === JSON.stringify(sent), '重复 requestId 返回相同投递结果')
  let second = await readStable('fixture-conversation-two', screen.inputCursor ?? screen.nextCursor)
  const secondSent = await tool('coder_send_task', { ...target, task: 'status', cursor: second.inputCursor ?? second.nextCursor, requestId: requestId('second') }, 'fixture-conversation-two')
  check(secondSent.delivery === 'sent', '第二个合法对话共享输入')
  const beforeManual = await readStable('fixture-conversation-one', second.inputCursor ?? second.nextCursor)
  await manualStatus()
  await readStable('fixture-conversation-one', beforeManual.inputCursor ?? beforeManual.nextCursor)
  const stale = await tool('coder_send_task', { ...target, task: 'status', cursor: beforeManual.inputCursor ?? beforeManual.nextCursor, requestId: requestId('stale') })
  check(stale.delivery === 'not_sent' && stale.code === 'stale_output', '手动输入使旧观察失效')
  const interrupted = await tool('coder_interrupt', { ...target, requestId: requestId('interrupt') })
  check(interrupted.delivery === 'sent', '共享输入时原生工具可中断')
  const readyForMenu = await readStable()
  const openedMenu = await tool('coder_send_task', { ...target, task: 'confirm', cursor: readyForMenu.inputCursor, requestId: requestId('menu-open') })
  check(openedMenu.delivery === 'sent', '通过 Hermes 工具打开合成交互菜单')
  let menu
  for (let attempt = 0; attempt < 30; attempt++) {
    menu = await tool('coder_read_output', target)
    if (menu.input?.kind === 'menu' && menu.text?.includes('Allow fixture action?')) break
    await page.waitForTimeout(150)
  }
  check(menu?.input?.kind === 'menu', 'Hermes 工具读取完整活动菜单')
  const answer = await tool('coder_send_keys', { ...target, requestId: requestId('menu-answer'), cursor: menu.nextCursor, key: 'text', text: 'y', intent: 'permission' })
  check(answer.delivery === 'sent', '通过 Hermes 按键工具填写已授权的合成回答')
  for (let attempt = 0; attempt < 30; attempt++) {
    menu = await tool('coder_read_output', target)
    if (menu.text?.includes('[y/n] y')) break
    await page.waitForTimeout(150)
  }
  const submitted = await tool('coder_send_keys', { ...target, requestId: requestId('menu-enter'), cursor: menu.nextCursor, key: 'enter', intent: 'permission' })
  const answered = await readStable()
  check(submitted.delivery === 'sent' && answered.text?.includes('APPROVED'), '菜单回答单独提交并确认输出')
  await dialog.getByRole('button', { name: '结束会话', exact: true }).click()
  const confirm = page.getByRole('dialog', { name: '结束 cc1 会话', exact: true })
  check(await confirm.getByRole('button', { name: '正常结束', exact: true }).isVisible(), '提供正常结束')
  check(await confirm.getByRole('button', { name: '强制结束', exact: true }).isVisible(), '提供强制结束')
  await confirm.getByRole('button', { name: '取消', exact: true }).click()
  check(await dialog.isVisible(), '取消结束保留终端')
  await dialog.getByRole('button', { name: '最大化终端', exact: true }).click()
  check((await dialog.getAttribute('class')).includes('dc-maximized'), '终端最大化')
  await dialog.getByRole('button', { name: '恢复终端大小', exact: true }).click()
  await dialog.getByRole('button', { name: '关闭终端', exact: true }).click()
  const afterClose = await tool('coder_list_sessions', { workspaceId: target.workspaceId, agentId: target.agentId })
  check(afterClose.sessions.find(session => session.slot === 1)?.exists === true, '关闭视图后会话仍存在')
  await page.getByRole('button', { name: '打开会话：终端交互验证', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.dc-terminal-connection')?.textContent?.includes('已连接'))
  await dialog.getByRole('button', { name: '结束会话', exact: true }).click()
  await confirm.getByRole('button', { name: '正常结束', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  const afterGraceful = await tool('coder_list_sessions', { workspaceId: target.workspaceId, agentId: target.agentId })
  check(afterGraceful.sessions.find(session => session.slot === 1)?.exists === false, '空闲会话正常结束')
  const restarted = await tool('coder_start_session', target)
  check(restarted.session?.exists === true, '重新启动会话以验证强制结束')
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await page.getByRole('button', { name: '打开会话：终端交互验证', exact: true }).waitFor()
  await page.getByRole('button', { name: '打开会话：终端交互验证', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('.dc-terminal-connection')?.textContent?.includes('已连接'))
  await dialog.getByRole('button', { name: '结束会话', exact: true }).click()
  await confirm.getByRole('button', { name: '强制结束', exact: true }).click()
  await dialog.waitFor({ state: 'detached' })
  const afterStop = await tool('coder_list_sessions', { workspaceId: target.workspaceId, agentId: target.agentId })
  check(afterStop.sessions.find(session => session.slot === 1)?.exists === false, '确认强制结束后远端会话结束')

  await page.setViewportSize({ width: 390, height: 844 })
  check(await page.locator('.dc-workbench').evaluate(node => node.scrollWidth <= node.clientWidth + 1), '390px 容器无横向溢出')
  await page.getByRole('combobox', { name: 'profile', exact: true }).selectOption('other')
  await page.getByLabel('Coder 服务地址').waitFor()
  check(await page.getByRole('button', { name: '退出登录', exact: true }).count() === 0, '新合法 profile 使用独立登录，不继承 default 凭证')
  await page.getByRole('combobox', { name: 'profile', exact: true }).selectOption('default')
  await page.getByRole('button', { name: '退出登录', exact: true }).waitFor()
  await page.getByRole('button', { name: '退出登录', exact: true }).click()
  await page.getByLabel('Coder 服务地址').waitFor()
  const loggedOut = await tool('coder_read_output', target)
  check(loggedOut.error?.code === 'login_required', '退出登录使工具登录失效')
  check(await page.locator('input[type=password]').inputValue() === '', '退出后前端不保留 Token')
  await login()
  await page.locator('.dc-tone-workspaces').click()
  const slots = page.getByLabel('terminal-lab 的会话槽位', { exact: true })
  await slots.getByRole('button', { name: /^terminal-lab cc9 / }).waitFor()
  check(await slots.getByRole('button').count() === 9, '工作区入口显示 cc1～cc9')
  check(await page.locator('.dc-workbench').evaluate(node => node.scrollWidth <= node.clientWidth + 1), '390px 容器九槽入口无横向溢出')
  check(errors.length === 0, '浏览器无未处理 JavaScript 错误')
  return { passed: results.length, results, pageErrors: errors }
}
