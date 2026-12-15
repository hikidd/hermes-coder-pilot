import { randomUUID } from 'node:crypto'
import headless, { type IBuffer, type IBufferCell } from '@xterm/headless'
import type { TerminalSnapshot } from '../shared/contracts.ts'
import { AppError, integer } from './errors.ts'

export interface InputObservation {
  kind: 'prompt' | 'busy' | 'menu' | 'trust' | 'unknown'
  reason: string; bracketedPaste: boolean; cursorLine: string; promptLine?: string; promptEmpty?: boolean
}
export type OutputView = 'history' | 'viewport'
export interface OutputPage {
  text: string; mode: 'screen' | 'append'; nextCursor: string; inputCursor: string; updated: boolean
  reset: boolean; truncated: boolean; inputReady: boolean; input: InputObservation; view: OutputView
}
export const TERMINAL_KEYS = ['up', 'down', 'left', 'right', 'home', 'end', 'enter', 'tab', 'shift-tab', 'space', 'escape', 'backspace', 'text'] as const
export type TerminalKey = typeof TERMINAL_KEYS[number]
const MAX_TEXT = 64 * 1024
export function boundedText(text: string, limit: number): string {
  let bytes = 0; const chars: string[] = []
  for (const char of text) { bytes += Buffer.byteLength(char); if (bytes > limit) break; chars.push(char) }
  return chars.join('')
}
function cellStyle(cell: IBufferCell): string {
  const codes: number[] = []
  if (cell.isBold()) codes.push(1)
  if (cell.isDim()) codes.push(2)
  if (cell.isItalic()) codes.push(3)
  if (cell.isUnderline()) codes.push(4)
  if (cell.isInverse()) codes.push(7)
  if (cell.isInvisible()) codes.push(8)
  if (cell.isStrikethrough()) codes.push(9)
  const fg = cell.getFgColor(), bg = cell.getBgColor()
  if (cell.isFgPalette()) codes.push(38, 5, fg)
  if (cell.isBgPalette()) codes.push(48, 5, bg)
  if (cell.isFgRGB()) codes.push(38, 2, (fg >> 16) & 255, (fg >> 8) & 255, fg & 255)
  if (cell.isBgRGB()) codes.push(48, 2, (bg >> 16) & 255, (bg >> 8) & 255, bg & 255)
  return codes.join(';')
}

function styledViewport(buffer: IBuffer, cols: number, rows: number): string | undefined {
  const scratch = buffer.getNullCell(), lines: string[] = []
  let bytes = 0, styled = false
  for (let row = 0; row < rows; row++) {
    const line = buffer.getLine(buffer.baseY + row)
    let text = '', style = '', end = 0
    if (line) for (let col = 0; col < cols; col++) {
      const cell = line.getCell(col, scratch)
      if (!cell || cell.getWidth() === 0) continue
      const next = cellStyle(cell)
      if (next !== style) {
        text += next ? `\x1b[0;${next}m` : '\x1b[0m'
        style = next
      }
      const chars = cell.getChars().replace(/[\x00-\x1f\x7f-\x9f]/g, '')
      text += chars || ' '
      if (chars || style) end = text.length
    }
    // 裁掉行末无样式的空单元，保留有背景色等样式的空格。
    text = text.slice(0, end)
    if (text.includes('\x1b')) { text += '\x1b[0m'; styled = true }
    bytes += Buffer.byteLength(text) + Number(row > 0)
    if (bytes > MAX_TEXT) return undefined
    lines.push(text)
  }
  return styled ? lines.join('\n') : undefined
}

export class TerminalOutput {
  private terminal = new headless.Terminal({ cols: 100, rows: 30, scrollback: 1500, allowProposedApi: true, logLevel: 'off' })
  private epoch = randomUUID()
  private revision = 0
  private inputRevision = 0
  private fingerprint = ''
  private inputFingerprint = ''
  private pending: Promise<void> = Promise.resolve()
  private snapshots = new Map<string, string>()
  private snapshotBytes = 0
  private listeners = new Set<() => void>()
  private disposed = false
  private overflow = false
  private lossy = false
  private clipped = false
  private pendingBytes = 0
  private screen = ''
  private viewport = ''
  private ansiText: string | undefined
  private input: InputObservation = { kind: 'unknown', reason: '尚未收到终端屏幕。', bracketedPaste: false, cursorLine: '' }
  get cursor(): string { return `${this.epoch}:${this.revision}` }
  get inputCursor(): string { return `${this.epoch}:input:${this.inputRevision}` }
  write(data: Buffer): void {
    if (this.disposed) return
    if (this.pendingBytes + data.length > 512 * 1024) {
      if (!this.overflow) this.pending = this.pending.then(() => { if (!this.disposed) this.capture() })
      this.overflow = true; this.lossy = true; return
    }
    this.pendingBytes += data.length
    this.pending = this.pending.then(async () => {
      try {
        if (this.disposed) return
        if (this.overflow) { this.terminal.reset(); this.newEpoch(); this.overflow = false }
        await new Promise<void>(resolve => this.terminal.write(data, resolve))
        this.capture()
      } finally { this.pendingBytes -= data.length }
    })
  }
  private capture(): void {
    const buffer = this.terminal.buffer.active; const lines: string[] = []; const visible: string[] = []
    for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? '')
    for (let i = 0; i < this.terminal.rows; i++) visible.push(lines[buffer.baseY + i] ?? '')
    const clean = (value: string) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '').trimEnd()
    const text = clean(lines.join('\n'))
    this.clipped = Buffer.byteLength(text) > MAX_TEXT
    this.screen = this.clipped ? Buffer.from(text).subarray(-MAX_TEXT).toString('utf8').replace(/^�+/, '') : text
    this.viewport = clean(visible.join('\n'))
    this.ansiText = styledViewport(buffer, this.terminal.cols, this.terminal.rows)
    const row = buffer.cursorY
    const before = buffer.getLine(buffer.baseY + row)?.translateToString(true, 0, buffer.cursorX) ?? ''
    let prompt = -1
    for (let i = visible.length - 1; i >= 0; --i) {
      if (/^\s*(?:❯|›|fixture>)(?:\s|$)/.test(visible[i]!) && !/^\s*[❯›]\s*\d+[.)]/.test(visible[i]!)) { prompt = i; break }
    }
    const relevant = visible.slice(prompt < 0 ? 0 : prompt).join('\n')
    const bracketedPaste = this.terminal.modes.bracketedPasteMode
    const emptyPrompt = prompt >= 0 && /^\s*(?:❯|›|fixture>)\s*$/.test(prompt === row ? before : visible[prompt]!)
    const common = { bracketedPaste, cursorLine: boundedText(visible[row] ?? '', 512), ...(prompt < 0 ? {} : { promptLine: boundedText(visible[prompt]!, 512), promptEmpty: emptyPrompt }) }
    if (this.lossy) this.input = { ...common, kind: 'unknown', reason: '终端数据曾丢失；需要重新建立完整屏幕。' }
    else if (/trust this folder|trust the files in this folder|信任此文件夹|信任这个文件夹|是否信任/i.test(relevant)) this.input = { ...common, kind: 'trust', reason: '观察到目录信任菜单；提交必须声明用户已授权的屏幕目录。' }
    else if (/Enter to select|Enter to confirm|↑\s*\/\s*↓ to navigate|Use arrow keys|Allow .*\?|Do you want to proceed|\[y\/n\]|是否允许|是否继续|Press Enter to/i.test(relevant)) this.input = { ...common, kind: 'menu', reason: '观察到交互菜单；使用按键工具回答，不能提交普通任务。' }
    else if (/esc to interrupt|ctrl[+. -]?c to interrupt/i.test(relevant)) this.input = { ...common, kind: 'busy', reason: '观察到运行提示；确认普通输入区域后可显式使用括号粘贴发送补充消息。' }
    else if (emptyPrompt) this.input = { ...common, kind: 'prompt', reason: '观察到空的普通任务输入行。' }
    else this.input = { ...common, kind: 'unknown', reason: prompt < 0 ? '活动视口未识别到普通输入行；请结合屏幕判断。' : '普通输入行可能已有文字；不要覆盖其他入口的输入。' }
    // 正文和旋转提示可以更新；输入行、输入模式或菜单变化才更新输入游标。
    const inputFingerprint = JSON.stringify([this.input.kind, bracketedPaste, this.terminal.modes.applicationCursorKeysMode, buffer.type, this.terminal.cols, this.terminal.rows, prompt, prompt < 0 ? this.viewport : visible[prompt], this.input.promptEmpty, this.lossy])
    if (inputFingerprint !== this.inputFingerprint) { this.inputFingerprint = inputFingerprint; ++this.inputRevision }
    const fingerprint = JSON.stringify([this.screen, this.viewport, this.ansiText, row, buffer.cursorX, this.terminal.cols, this.terminal.rows, this.input, this.terminal.modes.applicationCursorKeysMode])
    if (fingerprint !== this.fingerprint) { this.fingerprint = fingerprint; this.snapshot() }
  }
  private snapshot(): void {
    ++this.revision
    this.snapshots.set(this.cursor, this.screen); this.snapshotBytes += Buffer.byteLength(this.screen)
    while (this.snapshots.size > 16 || this.snapshotBytes > 128 * 1024) {
      const key = this.snapshots.keys().next().value!; this.snapshotBytes -= Buffer.byteLength(this.snapshots.get(key)!); this.snapshots.delete(key)
    }
    this.notify()
  }
  invalidateInput(): void { ++this.inputRevision; this.snapshot() }
  acceptsTaskCursor(cursor: string | undefined): boolean { return !!cursor && (cursor === this.cursor || cursor === this.inputCursor) }
  resize(cols: number, rows: number): void {
    this.pending = this.pending.then(() => { if (!this.disposed) { this.terminal.resize(cols, rows); this.capture() } })
  }
  private newEpoch(): void { this.epoch = randomUUID(); this.revision = 0; this.inputRevision = 0; this.fingerprint = ''; this.inputFingerprint = ''; this.snapshots.clear(); this.snapshotBytes = 0; this.screen = ''; this.viewport = ''; this.ansiText = undefined; this.input = { kind: 'unknown', reason: '等待完整终端屏幕。', bracketedPaste: false, cursorLine: '' } }
  reset(): void { this.pending = this.pending.then(() => { if (!this.disposed) { this.terminal.reset(); this.newEpoch(); this.lossy = false; this.clipped = false; this.notify() } }) }
  notify(): void { for (const listener of this.listeners) listener() }
  async flush(): Promise<void> { await this.pending }
  viewportSnapshot(): Omit<TerminalSnapshot, 'connected' | 'writable' | 'ended' | 'message'> {
    const buffer = this.terminal.buffer.active
    return { text: this.viewport, ...(this.ansiText !== undefined ? { ansiText: this.ansiText } : {}), cursor: this.cursor, cols: this.terminal.cols, rows: this.terminal.rows, cursorX: buffer.cursorX, cursorY: buffer.cursorY }
  }
  taskInput(text: string): string {
    if (this.terminal.modes.bracketedPasteMode) return `\x1b[200~${text}\x1b[201~\r`
    if (text.includes('\n')) throw new AppError('paste_not_ready', '此终端未启用括号粘贴，不能可靠提交多行任务；请在终端确认输入框。', 409)
    return text + '\r'
  }
  keyInput(key: TerminalKey, text: string, repeat: number): string {
    if (key === 'text') return this.terminal.modes.bracketedPasteMode ? `\x1b[200~${text}\x1b[201~` : text
    const prefix = this.terminal.modes.applicationCursorKeysMode ? '\x1bO' : '\x1b['
    const keys = { up: prefix + 'A', down: prefix + 'B', right: prefix + 'C', left: prefix + 'D', home: prefix + 'H', end: prefix + 'F', enter: '\r', tab: '\t', 'shift-tab': '\x1b[Z', space: ' ', escape: '\x1b', backspace: '\x7f' }
    return keys[key].repeat(repeat)
  }
  trustDirectoryMatches(directory: string): boolean { return this.viewport.split('\n').some(line => line.trim() === directory) }
  async read(cursor?: string, maxBytes = 16 * 1024, waitMs = 0, signal?: AbortSignal, view: OutputView = 'history'): Promise<OutputPage> {
    integer(maxBytes, 64, MAX_TEXT); integer(waitMs, 0, 10_000)
    if (view !== 'history' && view !== 'viewport') throw new AppError('invalid_view', '仅支持 history 或 viewport。')
    if (cursor !== undefined && (typeof cursor !== 'string' || !/^[a-f\d-]{36}:\d+$/.test(cursor))) throw new AppError('invalid_cursor', '无效的输出游标。')
    await this.flush()
    if (signal?.aborted) throw new AppError('cancelled', '读取已取消。', 409)
    if (cursor === this.cursor && waitMs > 0 && !this.disposed) {
      await new Promise<void>((resolve, reject) => {
        const done = () => { cleanup(); resolve() }
        const abort = () => { cleanup(); reject(new AppError('cancelled', '读取已取消。', 409)) }
        const cleanup = () => { clearTimeout(timer); this.listeners.delete(done); signal?.removeEventListener('abort', abort) }
        const timer = setTimeout(done, waitMs); this.listeners.add(done); signal?.addEventListener('abort', abort, { once: true })
        if (signal?.aborted) abort()
        else if (cursor !== this.cursor || this.disposed) done()
      })
      await this.flush()
    }
    const previous = cursor ? this.snapshots.get(cursor) : undefined
    const updated = cursor !== this.cursor
    const append = view === 'history' && updated && previous !== undefined && this.screen.startsWith(previous)
    const raw = !updated ? '' : view === 'viewport' ? this.viewport : append ? this.screen.slice(previous.length) : this.screen
    const text = Buffer.byteLength(raw) > maxBytes ? Buffer.from(raw).subarray(-maxBytes).toString('utf8').replace(/^�+/, '') : raw
    return { text, mode: append ? 'append' : 'screen', nextCursor: this.cursor, inputCursor: this.inputCursor, updated, reset: !!cursor && previous === undefined && cursor !== this.cursor, truncated: this.lossy || view === 'history' && this.clipped || text !== raw, inputReady: this.input.kind === 'prompt', input: { ...this.input }, view }
  }
  dispose(): void { this.disposed = true; this.notify(); void this.pending.finally(() => this.terminal.dispose()); this.snapshots.clear(); this.screen = ''; this.viewport = ''; this.ansiText = undefined }
}
