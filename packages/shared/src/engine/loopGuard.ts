import { DomainError, type EventInstance } from '../types'

export function guardLineage(
  history: EventInstance[],
  input: {
    eventType: string
    sourceCode: string
    parentId?: string
    traceId?: string
    maxHops: number
  },
  newTraceId: () => string
) {
  const byId = new Map(history.map((event) => [event.id, event]))
  const parent = input.parentId ? byId.get(input.parentId) : undefined
  if (input.parentId && !parent) throw new DomainError('PARENT_NOT_FOUND', '父事件不存在')
  if (parent && input.traceId && input.traceId !== parent.traceId)
    throw new DomainError('INVALID_LINEAGE', 'traceId 与父事件不一致')
  const hopCount = parent ? parent.hopCount + 1 : 0
  if (hopCount > input.maxHops) throw new DomainError('LOOP_DETECTED', '传播跳数超过 maxHops ' + input.maxHops)
  const visited = new Set<string>()
  let ancestor = parent
  while (ancestor) {
    if (
      visited.has(ancestor.id) ||
      (ancestor.eventType === input.eventType && ancestor.sourceCode === input.sourceCode)
    ) {
      throw new DomainError('LOOP_DETECTED', '因果链中已出现相同事件源和事件类型')
    }
    visited.add(ancestor.id)
    ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined
  }
  return { traceId: parent?.traceId ?? input.traceId ?? newTraceId(), hopCount }
}
