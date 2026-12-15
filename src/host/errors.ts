export class AppError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) { super(message) }
}
export function publicError(error: unknown): AppError {
  return error instanceof AppError ? error : new AppError('internal', '操作失败，请重试；详细网络响应不会显示，以免泄露凭证。', 500)
}
export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new AppError('invalid_data', '服务返回的数据格式不正确。', 502)
  return value as Record<string, unknown>
}
export function text(value: unknown, max = 512): string { return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, max) : '' }
export function uuid(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i.test(value)) throw new AppError('invalid_id', '无效的目标标识。')
  return value
}
export function integer(value: unknown, min: number, max: number): number {
  if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) throw new AppError('invalid_number', '参数超出允许范围。')
  return value as number
}
