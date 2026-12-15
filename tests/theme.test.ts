import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readThemePreference, saveThemePreference, TERMINAL_THEMES, THEME_STORAGE_KEY } from '../src/client/theme.ts'
test('theme preference accepts only light/dark and tolerates blocked or unavailable storage', () => {
  for (const value of ['light', 'dark'] as const) assert.equal(readThemePreference({ getItem: key => { assert.equal(key, THEME_STORAGE_KEY); return value } }), value)
  for (const value of [null, '', 'system', 'javascript:alert(1)']) assert.equal(readThemePreference({ getItem: () => value }), undefined)
  assert.equal(readThemePreference({ getItem() { throw new Error('storage denied') } }), undefined)
  assert.doesNotThrow(() => saveThemePreference({ setItem() { throw new Error('storage denied') } }, 'light'))
  const saved: string[][] = []; saveThemePreference({ setItem: (key, value) => { saved.push([key, value]) } }, 'dark')
  assert.deepEqual(saved, [[THEME_STORAGE_KEY, 'dark']])
})
test('both terminal themes have readable default foregrounds and complete ANSI palettes', () => {
  const luminance = (hex: string) => hex.slice(1).match(/../g)!.map(value => parseInt(value, 16) / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index]!, 0)
  for (const theme of Object.values(TERMINAL_THEMES)) {
    const a = luminance(theme.background), b = luminance(theme.foreground)
    assert((Math.max(a, b) + .05) / (Math.min(a, b) + .05) >= 7)
    for (const key of ['black', 'red', 'green', 'yellow', 'blue', 'magenta', 'cyan', 'white', 'brightBlack', 'brightRed', 'brightGreen', 'brightYellow', 'brightBlue', 'brightMagenta', 'brightCyan', 'brightWhite']) assert.match(theme[key as keyof typeof theme], /^#[a-f\d]{6}$/i)
  }
  assert.equal(TERMINAL_THEMES.light.background, '#0d1117')
  assert.deepEqual(TERMINAL_THEMES.light, TERMINAL_THEMES.dark)
})
