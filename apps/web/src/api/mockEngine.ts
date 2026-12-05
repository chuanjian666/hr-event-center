import {
  activeVersion,
  compileSchema,
  configDefaults,
  DomainError,
  evaluateFilter,
  fieldSemantics,
  isObject,
  parseFilter,
  sinkPlugins,
  sourcePlugins,
  transformPayload,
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
  type TransformRule,
} from '@hrmc/shared'
import { eventTypes, followupCopy, seedConfiguration } from './seedData'
import { attempt, definitionOf, id, preview, publish, requireItem, tickDue, windowEnd } from './routing'
import { invokeTool } from './mcp'

export const STORAGE_KEY = 'hrmc.phase1.v1'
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
        causationId: parent,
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
  const child = emit(eventTypes.followup, 2, {}, parent.eventId)
  const aira = state.deliveries.find(
    (d) => d.eventIds.includes(parent.eventId) && d.consumerCode === 'agent-aira'
  )!
  aira.callbackSummary = { ...aira.callbackSummary, derivedEventIds: [child.eventId] }
  tickDue(state, now)
  return state
}
function cleanConfig(schema: Schema, config: JsonObject): JsonObject {
  const data = { ...config }
  for (const [key, field] of Object.entries(schema.properties ?? {})) {
    if (!Object.hasOwn(data, key)) continue
    const optional = !schema.required?.includes(key)
    const value = data[key]
    if (optional && (value === undefined || value === '')) {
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
// Keep existing local subscriptions and trace IDs usable after the demo event rename.
function upgradeFollowup(state: RuntimeState) {
  const legacy = 'aira.onboarding.risk.detected'
  const def = state.definitions.find((d) => d.eventType === legacy)
  if (!def || state.definitions.some((d) => d.eventType === eventTypes.followup)) return state
  def.eventType = eventTypes.followup
  if (def.name === '入职风险预警') def.name = followupCopy.name
  if (def.description === 'Aira 分析入职里程碑后派生风险事件，由关怀 Agent 跟进。')
    def.description = followupCopy.description
  for (const version of def.versions) {
    if (version.samplePayload.reason === '转正面谈尚未完成')
      version.samplePayload.reason = followupCopy.reason
  }
  for (const sub of state.subscriptions.filter((s) => s.eventType === legacy)) {
    sub.eventType = def.eventType
    if (sub.name === '入职风险关怀') sub.name = followupCopy.subscription
  }
  for (const event of state.instances) {
    if (event.eventType === legacy) event.eventType = def.eventType
  }
  return state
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
      'batches',
      'auditLogs',
    ]
    if (isObject(state) && collections.every((key) => Array.isArray(state[key])))
      return upgradeFollowup(state as unknown as RuntimeState)
  } catch {
    /* A truncated local snapshot can be restored from the demo seed. */
  }
  return undefined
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
    const restored = readSnapshot(raw)
    this.state = restored ?? seedState(clock())
    if (!restored) this.persist(this.state)
  }
  getSnapshot = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  refresh = () => {
    const raw = this.storage?.getItem(STORAGE_KEY)
    if (raw && raw !== this.saved) {
      const restored = readSnapshot(raw)
      if (!restored) {
        this.reset()
        return
      }
      this.state = restored
      this.saved = raw
      this.listeners.forEach((fn) => fn())
    }
  }
  private persist(next: RuntimeState) {
    if (this.storage) {
      const raw = JSON.stringify(next)
      this.storage.setItem(STORAGE_KEY, raw)
      this.saved = raw
    }
    this.state = next
    this.listeners.forEach((fn) => fn())
  }
  private change<T>(fn: (state: RuntimeState) => T): T {
    this.refresh()
    const draft = structuredClone(this.state)
    const result = fn(draft)
    this.persist(draft)
    return result
  }
  reset() {
    this.persist(seedState(this.clock()))
  }
  tick() {
    this.refresh()
    const now = this.clock()
    if (
      this.state.batches.some((b) => b.status === 'OPEN' && Date.parse(b.windowEnd) <= now) ||
      this.state.deliveries.some(
        (d) =>
          d.callbackStatus === 'PROCESSING' &&
          !d.callbackReceivedAt &&
          Date.parse(d.attempts.at(-1)!.attemptedAt) + 1200 <= now
      )
    ) {
      this.change((s) => tickDue(s, now))
    }
  }
  dryRun(input: PublishRequest) {
    return preview(this.state, input)
  }
  publishEvent(input: PublishRequest) {
    return this.change((s) => publish(s, input, this.clock()))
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
    const instances = this.state.instances.filter((row) => row.correlationId === event.correlationId)
    const ids = new Set(instances.map((row) => row.id))
    return {
      correlationId: event.correlationId,
      instances,
      deliveries: this.state.deliveries.filter((d) => d.eventIds.some((key) => ids.has(key))),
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
  previewFilter(expr: string, rule: TransformRule, data: JsonObject) {
    return { matched: evaluateFilter(expr, data), outbound: transformPayload(data, rule) }
  }
  saveSource(input: EventSource) {
    return this.change((s) => {
      const previous = s.sources.find((row) => row.id === input.id)
      if (
        s.sources.some((row) => row.code === input.code && row.id !== input.id) ||
        (previous && previous.code !== input.code)
      )
        throw new DomainError('INVALID_CODE', '事件源编码重复或已绑定')
      const source = {
        ...input,
        id: input.id || crypto.randomUUID(),
        config: validatedConfig(sourcePlugins[input.pluginType].configSchema, input.config),
      }
      const needsKey = ['http_push', 'mcp'].includes(input.pluginType)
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
  async testSource(code: string) {
    await new Promise((resolve) => setTimeout(resolve, 400))
    return this.change((s) => {
      const source = requireItem(
        s.sources.find((row) => row.code === code),
        '事件源不存在'
      )
      validatedConfig(sourcePlugins[source.pluginType].configSchema, source.config)
      source.lastHealthCheckAt = new Date(this.clock()).toISOString()
      return sourcePlugins[source.pluginType].name + ' · 模拟握手成功，配置校验通过'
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
        if (!['http_push', 'mcp'].includes(source.pluginType))
          throw new DomainError('INVALID_PLUGIN', '当前插件无 API Key')
        source.apiKeyPrefix = key.slice(0, 15)
      } else {
        const item = requireItem(
          s.consumers.find((row) => row.code === code),
          '消费者不存在'
        )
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
      replace(s.consumers, {
        ...input,
        id: input.id || crypto.randomUUID(),
        mcpKeyPrefix: input.mcpKeyPrefix || generatedKey('hrmc_mcp_').slice(0, 15),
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
      const existing = s.definitions.find((row) => row.eventType === input.eventType)
      if (existing) {
        Object.assign(existing, input)
        return
      }
      const schema: Schema = { type: 'object', properties: {} }
      s.definitions.push({
        ...input,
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
            fieldSemantics: {},
            createdAt: new Date(this.clock()).toISOString(),
            changelog: '初始版本',
          },
        ],
      })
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
        fieldSemantics: fieldSemantics(jsonSchema),
        createdAt: new Date(this.clock()).toISOString(),
      })
      def.activeSchemaVersion = version
      return version
    })
  }
  saveSubscription(input: Subscription) {
    this.change((s) => {
      const def = definitionOf(s, input.eventType)
      requireItem(
        s.consumers.find((c) => c.code === input.consumerCode),
        '消费者不存在'
      )
      parseFilter(input.filterExpr)
      transformPayload(activeVersion(def).samplePayload, input.transformRule)
      if (input.deliveryMode === 'DIGEST') {
        const config = input.digestConfig
        if (!config || config.maxBatchSize < 1 || config.intervalSeconds < 1)
          throw new DomainError('INVALID_DIGEST', '请填写有效聚合窗口')
        windowEnd(config, this.clock())
      }
      const old = s.subscriptions.find((row) => row.id === input.id)
      const status =
        def.sensitivityLevel === 'CONFIDENTIAL'
          ? 'PENDING_APPROVAL'
          : old?.status === 'PAUSED'
            ? 'PAUSED'
            : 'ACTIVE'
      replace(s.subscriptions, {
        ...structuredClone(input),
        id: input.id || crypto.randomUUID(),
        status,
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
  replay(ids: string[], shadow: boolean, target?: string) {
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
          { original: event.id, target, shadow }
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
