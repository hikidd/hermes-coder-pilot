import { posix } from 'node:path'
import { AppError, integer } from './errors.ts'
import { TERMINAL_KEYS, type TerminalKey } from './terminal-output.ts'

export type TaskInputMode = 'prompt' | 'paste'
export interface KeyStroke {
  key: TerminalKey; text?: string; repeat?: number
  intent: 'answer' | 'permission' | 'trust'; trustDirectory?: string
}
export function taskInputMode(value: unknown = 'prompt'): TaskInputMode {
  if (value !== 'prompt' && value !== 'paste') throw new AppError('invalid_input_mode', 'inputMode 仅支持 prompt 或 paste。')
  return value
}
export function keyStroke(value: KeyStroke): Required<Pick<KeyStroke, 'key' | 'text' | 'repeat' | 'intent'>> & Pick<KeyStroke, 'trustDirectory'> {
  if (!value || !TERMINAL_KEYS.includes(value.key) || !['answer', 'permission', 'trust'].includes(value.intent)) throw new AppError('invalid_keys', '请提供支持的命名按键和用途。')
  const repeat = integer(value.repeat ?? 1, 1, 10)
  if (repeat !== 1 && !['up', 'down', 'left', 'right', 'home', 'end', 'backspace'].includes(value.key)) throw new AppError('invalid_keys', '提交、切换选项和文字操作每次只能执行一次。')
  const text = value.text ?? ''
  if (typeof text !== 'string' || value.key === 'text' && (!text || Buffer.byteLength(text) > 4096 || /[\u0000-\u001f\u007f-\u009f]/.test(text) || /^\s*\//.test(text)) || value.key !== 'text' && text !== '') throw new AppError('invalid_keys', 'text 按键需要最多 4 KiB 的单行文字，不接受控制字符或斜杠命令；其他按键不能携带文字。')
  const directory = value.trustDirectory
  if (directory !== undefined && (typeof directory !== 'string' || directory.length > 512 || !posix.isAbsolute(directory) || directory === '/' || posix.normalize(directory) !== directory || /[\u0000-\u001f\u007f-\u009f*?\[\]{}]/.test(directory))) throw new AppError('invalid_directory', 'trustDirectory 必须是已授权的明确绝对目录，不支持通配符、根目录或路径跳转。')
  return { key: value.key, text, repeat, intent: value.intent, ...(directory === undefined ? {} : { trustDirectory: directory }) }
}
