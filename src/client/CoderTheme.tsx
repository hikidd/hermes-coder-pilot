import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useTheme } from '@hermes/plugin-sdk'
import { readThemePreference, saveThemePreference, THEME_STORAGE_KEY, type CoderTheme } from './theme.ts'
import { WorkbenchIcon as Icon } from './WorkbenchIcon.tsx'
const ThemeContext = createContext<{ theme: CoderTheme; selectTheme: (theme: CoderTheme) => void } | undefined>(undefined)
function storedTheme() { try { return readThemePreference(window.localStorage) } catch { return undefined } }
export function CoderThemeProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<CoderTheme | undefined>(storedTheme)
  const { renderedMode: host } = useTheme()
  useEffect(() => {
    const sync = (event: StorageEvent) => { if (event.key === THEME_STORAGE_KEY || event.key === null) setPreference(storedTheme()) }
    window.addEventListener('storage', sync)
    return () => { window.removeEventListener('storage', sync) }
  }, [])
  const selectTheme = (theme: CoderTheme) => {
    setPreference(theme)
    try { saveThemePreference(window.localStorage, theme) } catch { /* In-memory choice remains available. */ }
  }
  return <ThemeContext.Provider value={{ theme: preference ?? host, selectTheme }}>{children}</ThemeContext.Provider>
}
export function useCoderTheme() {
  const value = useContext(ThemeContext)
  if (!value) throw new Error('Coder theme provider is missing')
  return value
}
export function CoderThemeSwitch({ compact = false }: { compact?: boolean }) {
  const { theme, selectTheme } = useCoderTheme()
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null)
  const optionsId = useId()
  useEffect(() => {
    if (!open) return
    const outside = (event: PointerEvent) => { if (!root.current?.contains(event.target as Node)) setOpen(false) }
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); setOpen(false); trigger.current?.focus() } }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape, true)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape, true) }
  }, [open])
  return <div ref={root} className={`dc-theme-switch ${compact ? 'dc-theme-compact' : ''}`} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false) }}>
    <button ref={trigger} className="dc-theme-trigger" type="button" aria-label="选择界面主题" aria-expanded={open} aria-controls={optionsId} title={`界面主题：${theme === 'light' ? '亮色' : '暗色'}`} onClick={() => setOpen(value => !value)}><Icon name={theme === 'light' ? 'sun' : 'moon'}/><span>主题</span></button>
    {open && <div id={optionsId} className="dc-theme-options" role="group" aria-label="界面主题">{(['light', 'dark'] as const).map(value => <button key={value} type="button" aria-label={value === 'light' ? '亮色主题' : '暗色主题'} aria-pressed={theme === value} onClick={() => { selectTheme(value); setOpen(false); trigger.current?.focus() }}><Icon name={value === 'light' ? 'sun' : 'moon'}/><span>{value === 'light' ? '亮色' : '暗色'}</span>{theme === value && <Icon name="check"/>}</button>)}</div>}
  </div>
}
