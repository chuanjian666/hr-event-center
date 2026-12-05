import {
  activeVersion,
  DomainError,
  evaluateFilter,
  object,
  toolScopes,
  transformPayload,
  validatePayload,
  type CallbackRequest,
  type CallbackResult,
  type Consumer,
  type JsonObject,
  type PublishRequest,
  type RuntimeState,
  type Schema,
  type ToolName,
} from '@hrmc/shared'
import { definitionOf, publish, requireItem } from './routing'

const string = { type: 'string', minLength: 1 }
const json = { type: 'object' }
const inputs: Record<ToolName, Schema> = {
  list_event_catalog: object({ keyword: string, category: string }, []),
  get_event_schema: object({ eventType: string, version: string }, ['eventType']),
  publish_event: object(
    { eventType: string, data: json, subject: string, causationId: string, idempotencyKey: string },
    ['eventType', 'data']
  ),
  query_event_history: object(
    {
      eventType: string,
      subject: string,
      correlationId: string,
      sinceHours: { type: 'integer', minimum: 1, maximum: 720 },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    },
    []
  ),
  report_delivery_result: object(
    { deliveryId: string, status: { type: 'string', enum: ['PROCESSING', 'SUCCEEDED', 'FAILED'] }, summary: json },
    ['deliveryId', 'status']
  ),
}
export function catalog(state: RuntimeState, args: JsonObject = {}) {
  const keyword = String(args.keyword ?? '').toLowerCase()
  return state.definitions
    .filter(
      (d) =>
        d.status === 'ACTIVE' &&
        (!args.category || d.category === args.category) &&
        [d.eventType, d.name, d.description].join(' ').toLowerCase().includes(keyword)
    )
    .map(({ eventType, name, description, category, activeSchemaVersion, sensitivityLevel }) => ({
      eventType,
      name,
      description,
      category,
      activeSchemaVersion,
      sensitivityLevel,
    }))
}
export function queryHistory(state: RuntimeState, consumer: Consumer, args: JsonObject, now: number) {
  const subs = state.subscriptions.filter((s) => s.status === 'ACTIVE' && s.consumerCode === consumer.code)
  const rows = []
  for (const event of state.instances) {
    if (
      Date.parse(event.receivedAt) < now - Number(args.sinceHours ?? 168) * 3600000 ||
      (args.eventType && args.eventType !== event.eventType) ||
      (args.subject && args.subject !== event.subject) ||
      (args.correlationId && args.correlationId !== event.correlationId)
    )
      continue
    const sub = subs.find((s) => {
      if (s.eventType !== event.eventType) return false
      try {
        return evaluateFilter(s.filterExpr, event.data)
      } catch {
        return false
      }
    })
    if (!sub) continue
    const version = activeVersion(definitionOf(state, event.eventType), event.schemaVersion)
    const redactFields = Object.keys(version.fieldSemantics).filter((key) => version.fieldSemantics[key].pii)
    const permitted = transformPayload(event.data, sub.transformRule)
    rows.push({
      eventId: event.id,
      eventType: event.eventType,
      subject: event.subject,
      occurredAt: event.occurredAt,
      correlationId: event.correlationId,
      hopCount: event.hopCount,
      data: transformPayload(permitted, { mode: 'REDACT', redactFields }),
    })
    if (rows.length >= Number(args.limit ?? 20)) break
  }
  return rows
}
export function invokeTool(
  state: RuntimeState,
  actor: string,
  tool: ToolName,
  args: JsonObject,
  now: number
): unknown {
  const consumer = requireItem(
    state.consumers.find((c) => c.code === actor),
    '身份不存在'
  )
  if (consumer.status !== 'ACTIVE' || !consumer.mcpScopes.includes(toolScopes[tool])) {
    throw new DomainError('FORBIDDEN', '当前身份缺少有效权限 ' + toolScopes[tool])
  }
  const validation = validatePayload(inputs[tool], args, 'STRICT')
  if (!validation.allowed) throw new DomainError('INVALID_ARGUMENT', '工具参数无效', validation.errors)
  switch (tool) {
    case 'list_event_catalog':
      return catalog(state, args)
    case 'get_event_schema': {
      const def = definitionOf(state, String(args.eventType))
      if (def.status !== 'ACTIVE') throw new DomainError('NOT_FOUND', '事件未开放')
      return { eventType: def.eventType, ...activeVersion(def, args.version as string | undefined) }
    }
    case 'publish_event': {
      const def = definitionOf(state, String(args.eventType))
      if (def.sourceCode !== actor || !state.sources.some((s) => s.code === actor && s.pluginType === 'mcp'))
        throw new DomainError('FORBIDDEN', '该身份无权代表此事件源发布')
      return publish(state, args as unknown as PublishRequest, now)
    }
    case 'query_event_history':
      return queryHistory(state, consumer, args, now)
    case 'report_delivery_result': {
      const delivery = requireItem(
        state.deliveries.find((d) => d.id === args.deliveryId),
        '投递单不存在'
      )
      if (delivery.consumerCode !== actor) throw new DomainError('FORBIDDEN', '只能回写属于当前身份的投递单')
      if (delivery.isShadow || delivery.deliveryStatus !== 'DELIVERED')
        throw new DomainError('INVALID_DELIVERY', '仅可回写已送达的正式投递')
      delivery.callbackStatus = args.status as CallbackRequest['status']
      delivery.callbackSummary = structuredClone((args.summary ?? {}) as JsonObject)
      delivery.callbackReceivedAt = new Date(now).toISOString()
      return { deliveryId: delivery.id, callbackStatus: delivery.callbackStatus } satisfies CallbackResult
    }
  }
}
