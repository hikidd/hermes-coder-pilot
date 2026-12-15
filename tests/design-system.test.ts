import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const foundation = readFileSync(new URL('../src/client/styles.css', import.meta.url), 'utf8')
const board = readFileSync(new URL('../src/client/session-board.css', import.meta.url), 'utf8')
test('实际工作台覆盖层的辅助文字和占位符在亮暗背景达到4.5对比度', () => {
  const palettes = [board.split('.dc-root[data-coder-theme="dark"]')[0]!, board.split('.dc-root[data-coder-theme="dark"]')[1]!.split('}')[0]!]
  const luminance = (css: string, token: string) => {
    const match = css.match(new RegExp(`--dc-${token}: #([a-f\\d]{3,6});`, 'i'))?.[1]
    assert(match, `missing ${token}`)
    const hex = match.length === 3 ? [...match].map(char => char + char).join('') : match
    return hex.match(/../g)!.map(value => parseInt(value, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index]!, 0)
  }
  for (const palette of palettes) {
    const ink = luminance(palette, 'muted')
    for (const token of ['bg', 'surface', 'soft', 'preview-bg']) {
      const background = luminance(palette, token)
      assert((Math.max(ink, background) + .05) / (Math.min(ink, background) + .05) >= 4.5, `muted on ${token}`)
    }
  }
})
test('插件字体为 macOS 等宽字符、中文和符号保留回退', () => {
  for (const token of ['sans', 'mono']) {
    const font = foundation.match(new RegExp(`--dc-font-${token}:\\s*([^;]+);`))?.[1]
    assert(font, '插件字体声明必须存在')
    assert(font.includes('"PingFang SC"'))
    assert(font.includes('"Hiragino Sans GB"'))
    assert(font.includes('"Apple Symbols"'))
    if (token === 'mono') {
      const families = font.split(',').map(value => value.trim().replaceAll('"', ''))
      assert.deepEqual(families.slice(0, 5), ['ui-monospace', 'SFMono-Regular', 'Menlo', 'Monaco', 'Consolas'])
      assert.equal(families.at(-1), 'monospace')
      assert(!font.includes('Liberation Mono'))
    }
  }
})
test('both palettes keep text and the primary action readable', () => {
  const light = foundation.split('.dc-root[data-coder-theme="dark"]')[0]!
  const dark = foundation.split('.dc-root[data-coder-theme="dark"]')[1]!.split('}')[0]!
  const luminance = (hex: string) => hex.match(/../g)!.map(value => parseInt(value, 16) / 255)
    .map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
    .reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index]!, 0)
  for (const palette of [light, dark]) {
    const token = (name: string) => {
      const hex = palette.match(new RegExp(`--dc-${name}: #([a-f\\d]{6});`, 'i'))?.[1]
      assert(hex, `missing ${name}`)
      return luminance(hex)
    }
    for (const [ink, surface] of [['text', 'bg'], ['muted', 'bg'], ['muted', 'surface'], ['primary-ink', 'blue'], ['warning-ink', 'warning-bg'], ['error-ink', 'error-bg']]) {
      const a = token(ink!), b = token(surface!)
      assert((Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 4.5, `${ink} on ${surface} fails WCAG AA`)
    }
  }
})
