import {
  activeVersion,
  DomainError,
  evaluateFilter,
  guardLineage,
  isObject,
  transformPayload,
  validatePayload,
  type Delivery,
  type DigestConfig,
  type EventDefinition,
  type EventInstance,
  type Json,
  type JsonObject,
  type Preview,
  type PublishRequest,
  type PublishResult,
  type RuntimeState,
  type Subscription,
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
        return {
          ...base,
          matched: true,
          reason: '路由命中',
          outbound: transformPayload(input.data, sub.transformRule),
        }
      } catch (error) {
        return { ...base, matched: false, reason: (error as Error).message }
      }
    })
  return { validation, routes }
}

// Five-field numeric cron (local time), including lists, ranges and steps.
function cronValues(field: string, low: number, high: number): number[] {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part)
    if (!match) throw new DomainError('INVALID_CRON', '请输入五段数字 Cron 表达式')
    const range = match[1].split('-').map(Number)
    const first = match[1] === '*' ? low : range[0]
    const last = match[1] === '*' ? high : (range[1] ?? (match[2] ? high : first))
    const step = Number(match[2] ?? 1)
    if (first < low || last > high || last < first || step < 1)
      throw new DomainError('INVALID_CRON', 'Cron 字段超出范围')
    for (let n = first; n <= last; n += step) values.add(n)
  }
  return [...values].sort((a, b) => a - b)
}
export function windowEnd(config: DigestConfig, now: number): number {
  if (config.windowType === 'INTERVAL') return now + config.intervalSeconds * 1000
  const fields = config.cron.trim().split(/\s+/)
  if (fields.length !== 5) throw new DomainError('INVALID_CRON', 'Cron 需要分、时、日、月、星期五个字段')
  const [minutes, hours, days, months, weekdays] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ].map(([min, max], i) => cronValues(fields[i], min, max))
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  for (let i = 0; i < 366 * 8; i++, date.setDate(date.getDate() + 1)) {
    const day = days.includes(date.getDate())
    const week = weekdays.some((w) => w % 7 === date.getDay())
    const dayMatches = fields[2] !== '*' && fields[4] !== '*' ? day || week : day && week
    if (!months.includes(date.getMonth() + 1) || !dayMatches) continue
    for (const hour of hours)
      for (const minute of minutes) {
        const tick = new Date(date).setHours(hour, minute)
        if (tick > now) return tick
      }
  }
  throw new DomainError('INVALID_CRON', 'Cron 无有效触发时间')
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
  if (!failed && !delivery.isShadow && delivery.consumerCode === 'agent-aira')
    delivery.callbackStatus = 'PROCESSING'
}
function finishBatch(state: RuntimeState, delivery: Delivery, now: number) {
  const batch = state.batches.find((b) => b.id === delivery.digestBatchId)!
  batch.status = 'DELIVERED'
  attempt(delivery, now)
}
export function tickDue(state: RuntimeState, now: number) {
  let changed = false
  for (const delivery of state.deliveries) {
    if (delivery.deliveryStatus === 'PENDING' && delivery.digestBatchId) {
      const batch = state.batches.find((b) => b.id === delivery.digestBatchId)!
      if (Date.parse(batch.windowEnd) <= now) {
        finishBatch(state, delivery, now)
        changed = true
      }
    }
    if (
      delivery.consumerCode === 'agent-aira' &&
      delivery.callbackStatus === 'PROCESSING' &&
      !delivery.callbackReceivedAt &&
      now - Date.parse(delivery.attempts.at(-1)!.attemptedAt) >= 1200
    ) {
      const data = delivery.deliveredPayloadSnapshot?.data
      const employees = isObject(data) && Array.isArray(data.employees) ? data.employees.filter(isObject) : []
      const count = new Set(employees.map((e) => e.hrbpId).filter(Boolean)).size
      delivery.callbackStatus = 'SUCCEEDED'
      delivery.callbackSummary = { message: '已推送 ' + count + ' 位 HRBP', notifiedHrbpCount: count }
      delivery.callbackReceivedAt = new Date(now).toISOString()
      changed = true
    }
  }
  return changed
}
function groupKey(data: JsonObject, path: string): string {
  let value: Json = data
  for (const part of path.replace(/^data\./, '').split('.')) {
    if (!isObject(value) || !Object.hasOwn(value, part)) return 'default'
    value = value[part]
  }
  return typeof value === 'string' ? value : JSON.stringify(value)
}
function enqueueDigest(
  state: RuntimeState,
  event: EventInstance,
  sub: Subscription,
  data: JsonObject,
  shadow: boolean,
  now: number
) {
  const config = sub.digestConfig!
  const key = groupKey(event.data, config.groupBy)
  const time = event.receivedAt
  let delivery = state.deliveries.find(
    (d) =>
      d.subscriptionId === sub.id &&
      d.isShadow === shadow &&
      d.deliveryStatus === 'PENDING' &&
      d.digestBatchId &&
      d.deliveredPayloadSnapshot?.groupKey === key
  )
  if (!delivery) {
    const batch = {
      id: id('bat', now),
      subscriptionId: sub.id,
      groupKey: key,
      windowStart: time,
      windowEnd: new Date(windowEnd(config, now)).toISOString(),
      eventIds: [] as string[],
      status: 'OPEN' as const,
    }
    state.batches.push(batch)
    delivery = {
      id: id('dlv', now),
      subscriptionId: sub.id,
      consumerCode: sub.consumerCode,
      deliveryMode: 'DIGEST',
      digestBatchId: batch.id,
      isShadow: shadow,
      eventIds: [],
      deliveryStatus: 'PENDING',
      callbackStatus: 'NONE',
      attempts: [],
      createdAt: time,
      deliveredPayloadSnapshot: {
        specversion: '1.0',
        mode: 'DIGEST',
        batchId: batch.id,
        groupKey: key,
        eventType: event.eventType,
        windowStart: time,
        windowEnd: batch.windowEnd,
        count: 0,
        events: [],
      },
    }
    state.deliveries.unshift(delivery)
  }
  state.batches.find((b) => b.id === delivery.digestBatchId)!.eventIds.push(event.id)
  delivery.eventIds.push(event.id)
  const payload = delivery.deliveredPayloadSnapshot!
  const entries = payload.events as Json[]
  entries.push({ id: event.id, time: event.occurredAt, data })
  payload.count = delivery.eventIds.length
  if (delivery.eventIds.length >= config.maxBatchSize) finishBatch(state, delivery, now)
}
export function publish(
  state: RuntimeState,
  input: PublishRequest,
  now: number,
  replay?: { original: string; target?: string; shadow: boolean }
): PublishResult {
  tickDue(state, now)
  const def = definitionOf(state, input.eventType)
  if (def.status !== 'ACTIVE' || state.sources.find((s) => s.code === def.sourceCode)?.status !== 'ENABLED') {
    throw new DomainError('SOURCE_DISABLED', '事件定义或上游事件源未启用')
  }
  function result(event: EventInstance, deduplicated: boolean): PublishResult {
    return {
      eventId: event.id,
      correlationId: event.correlationId,
      hopCount: event.hopCount,
      deduplicated,
      validationStatus: event.validationStatus,
      matchedSubscriptions: state.deliveries.filter(
        (d) => d.eventIds.includes(event.id) && d.deliveryStatus !== 'FILTERED_OUT'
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
    () => id('corr', now)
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
    const shadow = !!replay?.shadow || sub.shadowMode
    if (route.matched && sub.deliveryMode === 'DIGEST') {
      enqueueDigest(state, event, sub, route.outbound!, shadow, now)
      continue
    }
    const delivery: Delivery = {
      id: id('dlv', now),
      subscriptionId: sub.id,
      consumerCode: sub.consumerCode,
      eventIds: [event.id],
      isShadow: shadow,
      deliveryMode: sub.deliveryMode,
      createdAt: time,
      attempts: [],
      deliveryStatus: 'FILTERED_OUT',
      callbackStatus: 'NONE',
    }
    if (route.matched) {
      delivery.deliveredPayloadSnapshot = {
        specversion: '1.0',
        id: event.id,
        source: event.sourceCode,
        type: event.eventType,
        subject: event.subject ?? '',
        time: event.occurredAt,
        datacontenttype: 'application/json',
        schemaversion: event.schemaVersion,
        ...(event.idempotencyKey ? { idempotencykey: event.idempotencyKey } : {}),
        correlationid: event.correlationId,
        causationid: event.causationId ?? null,
        hopcount: event.hopCount,
        data: route.outbound!,
      }
      attempt(delivery, now)
    } else delivery.lastError = route.reason
    state.deliveries.unshift(delivery)
  }
  return result(event, false)
}
