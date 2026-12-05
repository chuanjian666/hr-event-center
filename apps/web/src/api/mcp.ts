import {
  activeVersion,
  DomainError,
  object,
  toolScopes,
  validatePayload,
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
    { eventType: string, data: json, subject: string, parentId: string, idempotencyKey: string },
    ['eventType', 'data']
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
    .map(({ eventType, name, description, category, activeSchemaVersion }) => ({
      eventType,
      name,
      description,
      category,
      activeSchemaVersion,
    }))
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
  if (consumer.consumerType !== 'AGENT')
    throw new DomainError('FORBIDDEN', '仅 AGENT 类型消费者可调用 MCP 工具')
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
  }
}
