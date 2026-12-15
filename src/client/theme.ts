export type CoderTheme = 'light' | 'dark'
export const THEME_STORAGE_KEY = 'hermes-coder.theme'
export function readThemePreference(storage: Pick<Storage, 'getItem'>): CoderTheme | undefined {
  try { const value = storage.getItem(THEME_STORAGE_KEY); return value === 'light' || value === 'dark' ? value : undefined } catch { return undefined }
}
export function saveThemePreference(storage: Pick<Storage, 'setItem'>, theme: CoderTheme): void {
  try { storage.setItem(THEME_STORAGE_KEY, theme) } catch { /* A blocked store must not prevent an in-memory theme switch. */ }
}
// The terminal stays black in both UI themes; only its surrounding chrome changes.
const terminalTheme = { background: '#0d1117', foreground: '#c6d3e7', cursor: '#8db6ff', cursorAccent: '#0d1117', selectionBackground: '#35547b', selectionForeground: '#eff6ff', black: '#303e52', red: '#ff9e9e', green: '#60dfa0', yellow: '#ffc46b', blue: '#8db6ff', magenta: '#bf96ff', cyan: '#61daee', white: '#d3dff1', brightBlack: '#95a9c4', brightRed: '#ffb5b5', brightGreen: '#83efb8', brightYellow: '#ffda96', brightBlue: '#b0ceff', brightMagenta: '#d6b8ff', brightCyan: '#99eaf7', brightWhite: '#eff6ff' } as const
export const TERMINAL_THEMES = { light: terminalTheme, dark: terminalTheme } as const
