async page => {
  const origin = await page.evaluate(() => location.origin)
  const results = [], errors = []
  page.on('pageerror', error => errors.push(error.message))
  const check = (condition, message) => { if (!condition) throw new Error(message); results.push(message) }
  for (const width of [1280, 800]) {
    await page.setViewportSize({ width, height: 800 })
    await page.goto(origin + '/?shell=1')
    await page.locator('[data-fixture-content] .dc-root input').first().waitFor()
    for (const mode of ['light', 'dark']) {
      await page.locator('#fixture-host-theme').selectOption(mode)
      const state = await page.evaluate(() => {
        const sidebar = document.querySelector('[data-fixture-sidebar]')
        const content = document.querySelector('[data-fixture-content]')
        const plugin = content.querySelector('.dc-root')
        const button = sidebar.querySelector('button')
        const search = sidebar.querySelector('input')
        const input = plugin.querySelector('input[placeholder]')
        const css = element => { const s = getComputedStyle(element); return [s.fontFamily, s.color, s.backgroundColor, s.width, s.height] }
        const before = { button: css(button), search: css(search), placeholder: getComputedStyle(search, '::placeholder').color }
        const style = document.querySelector('style[data-hermes-coder]')
        style.disabled = true
        const without = { button: css(button), search: css(search), placeholder: getComputedStyle(search, '::placeholder').color }
        style.disabled = false
        const a = content.getBoundingClientRect(), b = plugin.getBoundingClientRect()
        let surface = input, background = 'rgb(255, 255, 255)'
        while (surface) {
          const value = getComputedStyle(surface).backgroundColor
          const parts = value.match(/[\d.]+/g)?.map(Number)
          if (parts && (parts.length === 3 || parts[3] === 1)) { background = value; break }
          surface = surface.parentElement
        }
        return { before, without, contentWidth: a.width, pluginWidth: b.width, left: b.left - a.left,
          contentScroll: content.scrollWidth, font: getComputedStyle(plugin).fontFamily,
          placeholder: input ? getComputedStyle(input, '::placeholder').color : null,
          opacity: input ? Number(getComputedStyle(input, '::placeholder').opacity) : 0, background }
      })
      check(JSON.stringify(state.before) === JSON.stringify(state.without), `${width} ${mode} 插件样式不改变合成宿主控件`)
      check(Math.abs(state.pluginWidth - state.contentWidth) < 2 && Math.abs(state.left) < 2 && state.contentScroll <= state.contentWidth + 1, `${width} ${mode} 插件占满剩余区域且不溢出`)
      check(state.font.includes('PingFang SC') && state.font.includes('Apple Symbols'), `${width} ${mode} 插件字体声明包含中文和符号回退`)
      const ink = state.placeholder?.match(/[\d.]+/g)?.map(Number), background = state.background.match(/[\d.]+/g)?.map(Number)
      check(ink?.length >= 3 && background?.length >= 3, `${width} ${mode} 读取插件占位符与背景颜色`)
      const alpha = (ink[3] ?? 1) * state.opacity
      const luminance = channels => channels.slice(0, 3).map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0)
      const foreground = luminance(ink.slice(0, 3).map((value, index) => value * alpha + background[index] * (1 - alpha))), surface = luminance(background)
      check((Math.max(foreground, surface) + .05) / (Math.min(foreground, surface) + .05) >= 4.5, `${width} ${mode} 插件占位符对比度达到4.5`)
    }
    const after = await page.evaluate(() => {
      const sidebar = document.querySelector('[data-fixture-sidebar]')
      const button = sidebar.querySelector('button')
      const before = getComputedStyle(button).cssText || [getComputedStyle(button).color, getComputedStyle(button).fontFamily].join('|')
      window.__HERMES_CODER_FIXTURE__.dispose()
      return { before, after: getComputedStyle(button).cssText || [getComputedStyle(button).color, getComputedStyle(button).fontFamily].join('|'),
        removed: !document.querySelector('style[data-hermes-coder]'), sidebar: sidebar.isConnected }
    })
    check(after.removed && after.sidebar && after.before === after.after, `${width} 卸载清理样式且保留宿主侧栏`)
  }
  check(errors.length === 0, '合成侧栏布局无未处理页面异常')
  return { passed: results.length, results, pageErrors: errors }
}
