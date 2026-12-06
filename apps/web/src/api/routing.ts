import {
  activeVersion,
  DomainError,
  evaluateFilter,
  guardLineage,
  validatePayload,
  type Delivery,
  type EventDefinition,
  type EventInstance,
  type Preview,
  type PublishRequest,
  type PublishResult,
  type RuntimeState,
} from '@hrmc/shared'

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function id(prefix: string, now = Date.now()) {
  let timestamp = ''
  let remaining = now
  for (let i = 0; i < 10; i++) {
    timestamp = alphabet[remaining % 32] + timestamp
    remaining = Math.floor(remaining / 32)
  }
  const random = Array.from(crypto.getRandomValues(new Uint8Array(16)), (n) => alphabet[n % 32]).join('')
  return prefix + '_' + timestamp + random
}
export function requireItem<T>(value: T | undefined, message: string): T {
  if (value === undefined) throw new DomainError('NOT_FOUND', message)
  return value
}
export function definitionOf(state: RuntimeState, type: string): EventDefinition {
  return requireItem(
    state.definitions.find((d) => d.eventType === type),
    '事件类型不存在'
  )
}
export function preview(state: RuntimeState, input: PublishRequest, target?: string): Preview {
  const def = definitionOf(state, input.eventType)
  const validation = validatePayload(
    activeVersion(def, input.schemaVersion).jsonSchema,
    input.data,
    def.validationMode
  )
  const routes = state.subscriptions
    .filter((s) => s.eventType === input.eventType && (!target || s.id === target))
    .map((sub) => {
      const base = { subscriptionId: sub.id, consumerCode: sub.consumerCode }
      if (
        sub.status !== 'ACTIVE' ||
        !state.consumers.some((c) => c.code === sub.consumerCode && c.status === 'ACTIVE')
      ) {
        return { ...base, matched: false, reason: '订阅或消费者未生效' }
      }
      try {
        if (!evaluateFilter(sub.filterExpr, input.data))
          return { ...base, matched: false, reason: 'CEL 返回 false · ' + sub.filterExpr }
        return { ...base, matched: true, reason: '路由命中' }
      } catch (error) {
        return { ...base, matched: false, reason: (error as Error).message }
      }
    })
  return { validation, routes }
}

export function attempt(delivery: Delivery, now: number, failed = false) {
  const at = new Date(now).toISOString()
  delivery.attempts.push({
    attemptNo: delivery.attempts.length + 1,
    attemptedAt: at,
    httpStatus: failed ? 503 : 202,
    responseBody: failed ? 'Service Unavailable' : 'Accepted',
    latencyMs: failed ? 980 : 24 + (delivery.id.charCodeAt(5) % 73),
  })
  delivery.deliveryStatus = failed ? 'DLQ' : 'DELIVERED'
  delivery.lastError = failed ? '下游服务暂不可用（HTTP 503）' : undefined
}
export function publish(
  state: RuntimeState,
  input: PublishRequest,
  now: number,
  replay?: { original: string; target?: string }
): PublishResult {
  const def = definitionOf(state, input.eventType)
  if (def.status !== 'ACTIVE' || state.sources.find((s) => s.code === def.sourceCode)?.status !== 'ENABLED') {
    throw new DomainError('SOURCE_DISABLED', '事件定义或上游事件源未启用')
  }
  function result(event: EventInstance, deduplicated: boolean): PublishResult {
    return {
      eventId: event.id,
      traceId: event.traceId,
      hopCount: event.hopCount,
      deduplicated,
      validationStatus: event.validationStatus,
      matchedSubscriptions: state.deliveries.filter(
        (d) => d.eventId === event.id && d.deliveryStatus !== 'FILTERED_OUT'
      ).length,
    }
  }
  if (input.idempotencyKey && !replay) {
    const existing = state.instances.find(
      (e) =>
        !e.isReplay &&
        e.sourceCode === def.sourceCode &&
        e.eventType === def.eventType &&
        e.idempotencyKey === input.idempotencyKey &&
        now - Date.parse(e.receivedAt) < def.dedupWindowSeconds * 1000
    )
    if (existing) return result(existing, true)
  }
  const lineage = guardLineage(
    state.instances,
    { ...input, sourceCode: def.sourceCode, maxHops: def.maxHops },
    () => id('trace', now)
  )
  const { validation, routes } = preview(state, input, replay?.target)
  if (!validation.allowed)
    throw new DomainError('SCHEMA_VALIDATION_FAILED', '参数未通过 STRICT 校验', validation.errors)
  const time = new Date(now).toISOString()
  const event: EventInstance = {
    ...structuredClone(input),
    ...lineage,
    id: id('evt', now),
    sourceCode: def.sourceCode,
    schemaVersion: input.schemaVersion ?? def.activeSchemaVersion,
    subject: input.subject || undefined,
    occurredAt: input.occurredAt ?? time,
    receivedAt: time,
    validationStatus: validation.status,
    validationErrors: validation.errors,
    isReplay: !!replay,
    replayedFromEventId: replay?.original,
  }
  state.instances.unshift(event)
  for (const route of routes) {
    const sub = state.subscriptions.find((s) => s.id === route.subscriptionId)!
    if (
      sub.status !== 'ACTIVE' ||
      !state.consumers.some((c) => c.code === sub.consumerCode && c.status === 'ACTIVE')
    )
      continue
    const delivery: Delivery = {
      id: id('dlv', now),
      subscriptionId: sub.id,
      consumerCode: sub.consumerCode,
      eventId: event.id,
      createdAt: time,
      attempts: [],
      deliveryStatus: 'FILTERED_OUT',
    }
    if (route.matched) {
      delivery.deliveredPayloadSnapshot = {
        specversion: '1.0',
        id: event.id,
        source: event.sourceCode,
        type: event.eventType,
        ...(event.subject ? { subject: event.subject } : {}),
        time: event.occurredAt,
        datacontenttype: 'application/json',
        schemaversion: event.schemaVersion,
        ...(event.idempotencyKey ? { idempotencykey: event.idempotencyKey } : {}),
        traceid: event.traceId,
        ...(event.parentId ? { parentid: event.parentId } : {}),
        hopcount: event.hopCount,
        data: structuredClone(event.data),
      }
      attempt(delivery, now)
    } else delivery.lastError = route.reason
    state.deliveries.unshift(delivery)
  }
  return result(event, false)
}
