import { DomainError, type ApiFailure } from '@hrmc/shared'
import { ZodError } from 'zod'
import { id } from './id'

export function fail(code: string, message: string, details?: unknown): never {
  throw new DomainError(code, message, details)
}
export function required<T>(item: T | null | undefined, label = '记录'): T {
  return item ?? fail('NOT_FOUND', label + '不存在')
}
const status: Record<string, number> = {
  UNAUTHORIZED: 401, FORBIDDEN: 403, NOT_FOUND: 404, PARENT_NOT_FOUND: 404, SCHEMA_NOT_FOUND: 404,
  LOOP_DETECTED: 409, INVALID_CODE: 409, SOURCE_IN_USE: 409, INVALID_STATE: 409, INTERNAL_ERROR: 500,
}
export function pgError(cause: unknown): { code?: string; constraint?: string } | undefined {
  for (let depth = 0; depth < 6 && cause !== null && typeof cause === 'object'; depth++) {
    const error = cause as { code?: unknown; constraint?: unknown; cause?: unknown }
    if (typeof error.code === 'string') {
      return { code: error.code, constraint: typeof error.constraint === 'string' ? error.constraint : undefined }
    }
    cause = error.cause
  }
}
export function failure(cause: unknown, requestId = id('req')): { status: number; body: ApiFailure } {
  let error = cause instanceof DomainError ? cause : new DomainError('INTERNAL_ERROR', '服务暂时无法完成请求')
  if (cause instanceof ZodError) error = new DomainError('INVALID_ARGUMENT', '请求参数无效', cause.issues)
  const code = pgError(cause)?.code
  if (code === '23505') error = new DomainError('INVALID_CODE', '唯一编码或版本已存在')
  if (code === '23503') error = new DomainError('INVALID_TARGET', '关联记录不存在或仍在使用中')
  if (['23502', '23514', '22P02', '22001', '22008', '22007'].includes(code ?? '') || code?.startsWith('FST_ERR_CTP'))
    error = new DomainError('INVALID_ARGUMENT', '请求参数无效')
  return { status: status[error.code] ?? 400, body: { error: { code: error.code, message: error.message, details: error.details ?? [], requestId } } }
}
