import {
  activeVersion,
  assertValidEventType,
  compileSchema,
  configDefaults,
  DomainError,
  evaluateFilter,
  isObject,
  parseFilter,
  sinkPlugins,
  sourcePlugins,
  validatePayload,
  type BatchPublishResult,
  type Consumer,
  type DefinitionInput,
  type EventSource,
  type JsonObject,
  type PublishRequest,
  type RuntimeState,
  type Schema,
  type Subscription,
  type ToolName,
} from '@hrmc/shared'
import { eventTypes, seedConfiguration } from './seedData'
import { attempt, definitionOf, id, preview, publish, requireItem } from './routing'
import { invokeTool } from './mcp'

export const STORAGE_KEY = 'hrmc.phase1.v11'
export type StoragePort = Pick<Storage, 'getItem' | 'setItem'>
export function seedState(now: number): RuntimeState {
  const state = seedConfiguration(now)
  function emit(type: string, minutesAgo: number, changes: JsonObject = {}, parent?: string) {
    const sample = activeVersion(definitionOf(state, type)).samplePayload
    return publish(
      state,
      {
        eventType: type,
        subject: type === eventTypes.org ? 'dept:DEPT-TECH' : 'emp:E100234',
        data: { ...sample, ...changes },
        parentId: parent,
      },
      now - minutesAgo * 60000
    )
  }
  for (let hour = 20; hour > 0; hour--) {
    emit(
      hour % 3 === 0 ? eventTypes.org : hour % 4 === 0 ? eventTypes.approval : eventTypes.ec,
      hour * 60 + 6,
      hour % 3 && hour % 4 ? { milestone: hour % 2 ? 'DAY_1' : 'DAY_90' } : {}
    )
  }
  emit(eventTypes.ec, 42, { milestone: 'DAY_1' })
  const failed = state.deliveries.find((d) => d.subscriptionId === 'sub-it' && d.deliveryStatus === 'DELIVERED')!
  failed.attempts = []
  for (let i = 0; i < 3; i++) attempt(failed, now - (42 - i) * 60000, true)
  emit(eventTypes.org, 7)
  const parent = emit(eventTypes.ec, 3, { milestone: 'DAY_90' })
  emit(eventTypes.followup, 2, {}, parent.eventId)
  return state
}
function cleanConfig(schema: Schema, config: JsonObject): JsonObject {
  const data = { ...config }
  for (const [key, field] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(data, key)) continue
    const optional = !schema.required?.includes(key)
    const value = data[key]
    const clearedNumber = value === null && (field.type === 'number' || field.type === 'integer')
    if (optional && (value === undefined || value === '' || clearedNumber)) {
      delete data[key]
    } else if (field.type === 'object' && isObject(value)) {
      const nested = cleanConfig(field, value)
      if (optional && Object.keys(nested).length === 0) delete data[key]
      else data[key] = nested
    }
  }
  return data
}
function validatedConfig(schema: Schema, config: JsonObject): JsonObject {
  const data = cleanConfig(schema, { ...configDefaults(schema), ...config })
  const check = validatePayload(schema, data, 'STRICT')
  if (!check.allowed) throw new DomainError('INVALID_CONFIG', '请检查插件配置', check.errors)
  function mask(node: Schema, value: JsonObject): JsonObject {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        const field = node.properties?.[key]
        if (field?.format === 'password' || field?.format === 'secret') return [key, '••••••••']
        return [key, field && isObject(item) ? mask(field, item) : item]
      })
    )
  }
  return mask(schema, data)
}
function generatedKey(prefix: string) {
  return prefix + crypto.randomUUID().replace(/-/g, '')
}
function replace<T extends { id: string }>(rows: T[], item: T) {
  const index = rows.findIndex((row) => row.id === item.id)
  if (index < 0) rows.unshift(item)
  else rows[index] = item
}
function readSnapshot(raw: string | null | undefined): RuntimeState | undefined {
  if (!raw) return undefined
  try {
    const state: unknown = JSON.parse(raw)
    const collections: (keyof RuntimeState)[] = [
      'sources',
      'definitions',
      'consumers',
      'subscriptions',
      'instances',
      'deliveries',
      'auditLogs',
    ]
    if (isObject(state) && collections.every((key) => Array.isArray(state[key]))) {
      const snapshot = state as unknown as RuntimeState
      for (const definition of snapshot.definitions) definition.retentionDays ??= 7
      return snapshot
    }
  } catch {
    /* A truncated local snapshot can be restored from the demo seed. */
  }
  return undefined
}

function pruneExpired(state: RuntimeState, now: number): number {
  const retentionDays = new Map(state.definitions.map((d) => [d.eventType, d.retentionDays]))
  const expired = new Set<string>()
  for (const event of state.instances) {
    const days = retentionDays.get(event.eventType) ?? 7
    if (now - Date.parse(event.receivedAt) >= days * 86_400_000) expired.add(event.id)
  }
  if (!expired.size) return 0
  state.instances = state.instances.filter((e) => !expired.has(e.id)).map((e) => ({
    ...e,
    parentId: e.parentId && expired.has(e.parentId) ? undefined : e.parentId,
    replayedFromEventId: e.replayedFromEventId && expired.has(e.replayedFromEventId) ? undefined : e.replayedFromEventId,
  }))
  state.deliveries = state.deliveries.filter((d) => !expired.has(d.eventId))
  return expired.size
}

export class MockEngine {
  private state: RuntimeState
  private saved: string | null = null
  private listeners = new Set<() => void>()
  constructor(
    private storage?: StoragePort,
    private clock: () => number = Date.now
  ) {
    const raw = storage?.getItem(STORAGE_KEY)
    this.saved = raw ?? null
    const now = clock()
    this.state = readSnapshot(raw) ?? seedState(now)
    pruneExpired(this.state, now)
    this.persist(this.state)
  }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  private updatedSnapshot() {
    const raw = this.storage?.getItem(STORAGE_KEY)
    if (raw && raw !== this.saved) {
      return readSnapshot(raw) ?? seedState(this.clock())
    }
  }
  purgeExpired(): number {
    const restored = this.updatedSnapshot()
    const next = restored ?? { ...this.state }
    const removed = pruneExpired(next, this.clock())
    if (removed || restored) this.persist(next)
    return removed
  }
  refresh = () => { this.purgeExpired() }
  private persist(next: RuntimeState) {
    if (this.storage) {
      const raw = JSON.stringify(next)
      if (raw !== this.storage.getItem(STORAGE_KEY)) this.storage.setItem(STORAGE_KEY, raw)
      this.saved = raw
    }
    this.state = next
    this.listeners.forEach((fn) => fn())
  }
  private change<T>(fn: (state: RuntimeState) => T): T {
    const draft = structuredClone(this.updatedSnapshot() ?? this.state)
    const result = fn(draft)
    this.persist(draft)
    return result
  }
  reset() {
    this.persist(seedState(this.clock()))
  }
  dryRun(input: PublishRequest) {
    return preview(this.state, input)
  }
  publishEvent(input: PublishRequest) {
    return this.change((s) => {
      const now = this.clock()
      pruneExpired(s, now)
      return publish(s, input, now)
    })
  }
  publishBatch(events: PublishRequest[]): BatchPublishResult {
    if (events.length > 100) throw new DomainError('BATCH_TOO_LARGE', '单次最多发布 100 条事件')
    return events.map((input) => {
      try {
        return { ok: true, result: this.publishEvent(input) }
      } catch (error) {
        if (!(error instanceof DomainError)) throw error
        return {
          ok: false,
          error: { code: error.code, message: error.message, details: error.details, requestId: id('req') },
        }
      }
    })
  }
  getTrace(eventId: string) {
    const event = requireItem(
      this.state.instances.find((row) => row.id === eventId),
      '事件实例不存在'
    )
    const instances = this.state.instances.filter((row) => row.traceId === event.traceId)
    const ids = new Set(instances.map((row) => row.id))
    return {
      traceId: event.traceId,
      instances,
      deliveries: this.state.deliveries.filter((d) => ids.has(d.eventId)),
    }
  }
  readResource(actor: string, uri: string) {
    const root = 'hrmc://catalog/events'
    if (uri === root) return invokeTool(this.state, actor, 'list_event_catalog', {}, this.clock())
    if (uri.startsWith(root + '/'))
      return invokeTool(
        this.state,
        actor,
        'get_event_schema',
        { eventType: uri.slice(root.length + 1) },
        this.clock()
      )
    throw new DomainError('NOT_FOUND', 'MCP 资源不存在')
  }
  previewFilter(expr: string, data: JsonObject) {
    return { matched: evaluateFilter(expr, data) }
  }
  saveSource(input: EventSource) {
    return this.change((s) => {
      const previous = s.sources.find((row) => row.id === input.id)
      if (
        s.sources.some((row) => row.code === input.code && row.id !== input.id) ||
        (previous && previous.code !== input.code)
      )
        throw new DomainError('INVALID_CODE', '事件源编码重复或已绑定')
      const plugin = sourcePlugins[input.pluginType]
      const source = {
        ...input,
        id: input.id || crypto.randomUUID(),
        config: validatedConfig(plugin.configSchema, input.config ?? {}),
      }
      const needsKey = plugin.mode === 'passive'
      const key = needsKey && !previous?.apiKeyPrefix ? generatedKey('hrmc_src_') : undefined
      source.apiKeyPrefix = needsKey ? (key?.slice(0, 15) ?? previous?.apiKeyPrefix) : undefined
      replace(s.sources, source)
      return key
    })
  }
  deleteSource(code: string) {
    this.change((state) => {
      requireItem(
        state.sources.find((source) => source.code === code),
        '事件源不存在'
      )
      if (state.definitions.some((d) => d.sourceCode === code))
        throw new DomainError('SOURCE_IN_USE', '请先解除事件定义与来源的绑定')
      state.sources = state.sources.filter((source) => source.code !== code)
    })
  }
  toggleSource(code: string) {
    this.change((s) => {
      const item = requireItem(
        s.sources.find((row) => row.code === code),
        '事件源不存在'
      )
      item.status = item.status === 'ENABLED' ? 'DISABLED' : 'ENABLED'
    })
  }
  rotateKey(code: string, kind: 'source' | 'mcp' | 'signing') {
    return this.change((s) => {
      const key = generatedKey({ source: 'hrmc_src_', mcp: 'hrmc_mcp_', signing: 'sig_' }[kind])
      if (kind === 'source') {
        const source = requireItem(
          s.sources.find((row) => row.code === code),
          '事件源不存在'
        )
        if (sourcePlugins[source.pluginType].mode !== 'passive')
          throw new DomainError('INVALID_PLUGIN', '当前插件无 API Key')
        source.apiKeyPrefix = key.slice(0, 15)
      } else {
        const item = requireItem(
          s.consumers.find((row) => row.code === code),
          '消费者不存在'
        )
        if (kind === 'mcp' && item.consumerType !== 'AGENT')
          throw new DomainError('INVALID_CONSUMER', '仅 AGENT 类型消费者支持 MCP Key')
        item[kind === 'mcp' ? 'mcpKeyPrefix' : 'signingSecretPrefix'] = key.slice(0, 15)
      }
      return key
    })
  }
  saveConsumer(input: Consumer) {
    this.change((s) => {
      if (
        s.consumers.some(
          (c) => (c.code === input.code && c.id !== input.id) || (c.id === input.id && c.code !== input.code)
        )
      )
        throw new DomainError('INVALID_CODE', '消费者编码重复或已绑定')
      const isAgent = input.consumerType === 'AGENT'
      replace(s.consumers, {
        ...input,
        id: input.id || crypto.randomUUID(),
        mcpScopes: isAgent ? input.mcpScopes : [],
        mcpKeyPrefix: isAgent ? input.mcpKeyPrefix || generatedKey('hrmc_mcp_').slice(0, 15) : undefined,
        signingSecretPrefix: input.signingSecretPrefix || generatedKey('sig_').slice(0, 10),
      })
    })
  }
  saveDefinition(input: DefinitionInput) {
    this.change((s) => {
      requireItem(
        s.sources.find((row) => row.code === input.sourceCode),
        '事件源不存在'
      )
      const category = input.category.trim()
      if (!category) throw new DomainError('INVALID_CATEGORY', '请填写业务域')
      const days = input.retentionDays
      if (days !== undefined && (!Number.isInteger(days) || days < 1 || days > 36500))
        throw new DomainError('INVALID_RETENTION', '过期时间须为不小于 1 天的整数')
      const existing = s.definitions.find((row) => row.eventType === input.eventType)
      const normalized = { ...input, category, retentionDays: days ?? existing?.retentionDays ?? 7 }
      if (existing) {
        Object.assign(existing, normalized)
        pruneExpired(s, this.clock())
        return
      }
      assertValidEventType(input.eventType)
      const schema: Schema = { type: 'object', properties: {} }
      s.definitions.push({
        ...normalized,
        id: crypto.randomUUID(),
        activeSchemaVersion: 'v1',
        maxHops: 5,
        dedupWindowSeconds: 86400,
        status: 'ACTIVE',
        versions: [
          {
            version: 'v1',
            jsonSchema: schema,
            samplePayload: {},
            createdAt: new Date(this.clock()).toISOString(),
            changelog: '初始版本',
          },
        ],
      })
      pruneExpired(s, this.clock())
    })
  }
  publishVersion(eventType: string, jsonSchema: Schema, samplePayload: JsonObject, changelog: string) {
    return this.change((s) => {
      compileSchema(jsonSchema)
      const validation = validatePayload(jsonSchema, samplePayload, 'STRICT')
      if (!validation.allowed) throw new DomainError('INVALID_SAMPLE', '示例与 Schema 不符', validation.errors)
      const def = definitionOf(s, eventType)
      const version = 'v' + (def.versions.length + 1)
      def.versions.push({
        version,
        jsonSchema,
        samplePayload,
        changelog,
        createdAt: new Date(this.clock()).toISOString(),
      })
      def.activeSchemaVersion = version
      return version
    })
  }
  saveSubscription(input: Subscription) {
    this.change((s) => {
      definitionOf(s, input.eventType)
      requireItem(
        s.consumers.find((c) => c.code === input.consumerCode),
        '消费者不存在'
      )
      parseFilter(input.filterExpr)
      const old = s.subscriptions.find((row) => row.id === input.id)
      replace(s.subscriptions, {
        ...structuredClone(input),
        id: input.id || crypto.randomUUID(),
        status: old?.status ?? 'ACTIVE',
        sinkConfig: validatedConfig(sinkPlugins[input.sinkType].configSchema, input.sinkConfig),
      })
    })
  }
  transitionSubscription(id: string, action: 'approve' | 'reject' | 'pause' | 'resume') {
    this.change((s) => {
      const sub = requireItem(
        s.subscriptions.find((row) => row.id === id),
        '订阅不存在'
      )
      const from = { approve: 'PENDING_APPROVAL', reject: 'PENDING_APPROVAL', pause: 'ACTIVE', resume: 'PAUSED' }[
        action
      ]
      if (sub.status !== from) throw new DomainError('INVALID_STATE', '订阅状态已变更')
      sub.status = ({ approve: 'ACTIVE', reject: 'REJECTED', pause: 'PAUSED', resume: 'ACTIVE' } as const)[action]
    })
  }
  retry(ids: string[]) {
    return this.change((s) => {
      for (const key of new Set(ids)) {
        const delivery = requireItem(
          s.deliveries.find((d) => d.id === key),
          '投递不存在'
        )
        if (!['DLQ', 'FAILED'].includes(delivery.deliveryStatus))
          throw new DomainError('INVALID_STATE', '只能重试失败投递')
        attempt(delivery, this.clock())
      }
      return new Set(ids).size
    })
  }
  replay(ids: string[], target?: string) {
    return this.change((s) =>
      [...new Set(ids)].map((key) => {
        const event = requireItem(
          s.instances.find((e) => e.id === key),
          '事件不存在'
        )
        if (
          target &&
          !s.subscriptions.some(
            (sub) => sub.id === target && sub.eventType === event.eventType && sub.status === 'ACTIVE'
          )
        )
          throw new DomainError('INVALID_TARGET', '目标订阅与事件不匹配或未生效')
        return publish(
          s,
          {
            eventType: event.eventType,
            schemaVersion: event.schemaVersion,
            subject: event.subject,
            data: event.data,
            occurredAt: event.occurredAt,
          },
          this.clock(),
          { original: event.id, target }
        )
      })
    )
  }
  callTool(actor: string, tool: ToolName, args: JsonObject): unknown {
    try {
      return this.change((s) => {
        const result = invokeTool(s, actor, tool, args, this.clock())
        s.auditLogs.unshift({
          id: id('log'),
          actor,
          action: tool,
          createdAt: new Date(this.clock()).toISOString(),
          result: 'OK',
        })
        return result
      })
    } catch (error) {
      if (error instanceof DomainError)
        this.change((s) =>
          s.auditLogs.unshift({
            id: id('log'),
            actor,
            action: tool,
            createdAt: new Date(this.clock()).toISOString(),
            result: error.code,
          })
        )
      throw error
    }
  }
}
