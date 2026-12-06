import { DomainError } from './types'

export const EVENT_TYPE_MAX_LENGTH = 128
export const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,3}$/
export const EVENT_TYPE_EXAMPLE = 'hr.onboarding.milestone.reached'
export const EVENT_TYPE_HINT =
  '使用 3~4 段小写点分格式：<域>.<实体>.<动作> 或 <域>.<子域>.<实体>.<动作>，末尾用过去分词（如 ' + EVENT_TYPE_EXAMPLE + '）'

export function isValidEventType(value: string): boolean {
  return value.length <= EVENT_TYPE_MAX_LENGTH && EVENT_TYPE_PATTERN.test(value)
}

export function assertValidEventType(value: string): string {
  if (!isValidEventType(value)) throw new DomainError('INVALID_EVENT_TYPE', EVENT_TYPE_HINT)
  return value
}
