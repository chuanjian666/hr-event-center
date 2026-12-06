import { and, eq } from 'drizzle-orm'
import { EVENT_TYPE_HINT, EVENT_TYPE_MAX_LENGTH, EVENT_TYPE_PATTERN, parseFilter, scopes, validatePayload } from '@hrmc/shared'
import { z } from 'zod'
import type { FastifyInstance } from 'fastify'
import { database, transaction, type Db, type Services } from '../db/client'
import { eventSources as sources, eventDefinitions as defs, eventSchemaVersions as schemas,
  eventConsumers as consumers, eventSubscriptions as subs, auditLogs } from '../db/schema'
import { sources as sourcePlugins, sinks, describePlugin } from '../plugins/registry'
import { encrypt, hashKey, newKey } from '../core/crypto'
import { updateConfig } from '../core/secretConfig'
import { fail, pgError, required } from '../core/errors'
import { jsonObject, schemaObject } from '../core/inputs'
import { consumerDto, listDefinitions, listSubscriptions, sourceDto } from '../core/stateMapper'

const code = z.string().regex(/^[a-z][a-z0-9-]*$/).max(64)
const name = z.string().trim().min(1).max(128)
const sourceInput = z.object({
  code, name, pluginType: name, sourceKind: z.enum(['SERVICE', 'SAAS', 'AGENT']),
  description: z.string().optional(), status: z.enum(['ENABLED', 'DISABLED', 'ERROR']).default('ENABLED'),
  config: jsonObject.default({}),
})
const consumerInput = z.object({
  code, name, description: z.string().optional(), consumerType: z.enum(['AGENT', 'SERVICE']),
  status: z.enum(['ACTIVE', 'SUSPENDED']).default('ACTIVE'), ownerName: z.string().max(64).default(''),
  ownerContact: z.string().max(128).default(''), rateLimitPerMin: z.number().int().positive().default(120),
  mcpScopes: z.array(z.enum(scopes)).default([]),
})
const defInput = z.object({
  eventType: z.string().max(EVENT_TYPE_MAX_LENGTH).regex(EVENT_TYPE_PATTERN, EVENT_TYPE_HINT),
  name, description: z.string().default(''),
  category: z.string().trim().max(64), validationMode: z.enum(['STRICT', 'WARN', 'NONE']).default('STRICT'),
  sourceCode: code.nullish(), sourceId: z.string().uuid().nullish(), maxHops: z.number().int().min(1).max(20).default(5),
  dedupWindowSeconds: z.number().int().nonnegative().default(86400), status: z.enum(['DRAFT', 'ACTIVE', 'DEPRECATED']).default('ACTIVE'),
  retentionDays: z.number().int().min(1).max(36500).default(7),
})
// Existing definitions keep their immutable event type, including legacy names.
const defUpdateInput = defInput.extend({ eventType: z.string() })
const versionInput = z.object({ jsonSchema: schemaObject, samplePayload: jsonObject.default({}), changelog: z.string().default(''),
  version: z.string().regex(/^v[1-9]\d*$/).max(32).optional() })
const retryPolicy = z.object({ maxAttempts: z.number().int().positive().default(5), initialDelaySec: z.number().nonnegative().default(10),
  timeoutMs: z.number().int().positive().max(2147483647).default(8000), backoffMultiplier: z.number().min(1).default(3) })
const subInput = z.object({
  name, description: z.string().optional(), consumerCode: code.optional(), consumerId: z.string().uuid().optional(),
  eventType: z.string().optional(), eventId: z.string().uuid().optional(), sinkType: z.string().default('webhook'),
  sinkConfig: jsonObject.default({}), filterExpr: z.string().default(''), retryPolicy: retryPolicy.default({}),
  status: z.enum(['PENDING_APPROVAL', 'ACTIVE', 'PAUSED', 'REJECTED']).default('ACTIVE'),
})
export const routeId = (params: unknown) => z.object({ id: z.string().uuid() }).parse(params).id

async function write<T>(services: Services, action: string, resourceType: string, fn: (db: Db) => Promise<T & { id: string }>) {
  return transaction(services.pool, async client => {
    const db = database(client)
    const result = await fn(db)
    await db.insert(auditLogs).values({ actor: 'admin', action, resourceType, resourceId: result.id })
    return result
  })
}

export function configurationRoutes(app: FastifyInstance, services: Services, triggerRetentionCleanup: () => void) {
  const { db, config } = services
  const key = config.ENCRYPTION_KEY
  app.get('/plugins/sources', async () => sourcePlugins.list().map(plugin => ({ ...describePlugin(plugin), mode: plugin.mode, endpoint: plugin.endpoint })))
  app.get('/plugins/sinks', async () => sinks.list().map(describePlugin))
  app.get('/sources', async () => (await db.select().from(sources).orderBy(sources.code)).map(sourceDto))
  function saveSource(body: unknown, id?: string) {
    return write(services, id ? 'UPDATE_SOURCE' : 'CREATE_SOURCE', 'source', async db => {
      const old = id ? required((await db.select().from(sources).where(eq(sources.id, id)).for('update'))[0]) : undefined
      const input = sourceInput.parse({ ...old, ...jsonObject.parse(body) })
      sourcePlugins.get(input.pluginType)
      if (old && old.code !== input.code) fail('INVALID_CODE', '已绑定的编码不可修改')
      const { publicFields, encrypted } = updateConfig(old?.configPublic ?? {}, old?.configEncrypted ?? null, input.config, key)
      const { config: _, ...fields } = input
      const values = { ...fields, configPublic: publicFields, configEncrypted: encrypted }
      const apiKey = old ? undefined : newKey('hrmc_src_')
      const [row] = old ? await db.update(sources).set(values).where(eq(sources.id, old.id)).returning()
        : await db.insert(sources).values({ ...values, apiKeyHash: hashKey(apiKey!), apiKeyPrefix: apiKey!.slice(0, 16) }).returning()
      return { ...sourceDto(row), apiKey }
    })
  }
  app.post('/sources', async (req, reply) => reply.code(201).send(await saveSource(req.body)))
  app.patch('/sources/:id', req => saveSource(req.body, routeId(req.params)))
  app.delete('/sources/:id', req => write(services, 'DELETE_SOURCE', 'source', async db => {
    const id = routeId(req.params)
    try {
      return required((await db.delete(sources).where(eq(sources.id, id)).returning({ id: sources.id }))[0])
    } catch (error) {
      const code = pgError(error)?.code
      if (code === '23503' || code === '23001') fail('SOURCE_IN_USE', '事件源仍有关联事件')
      throw error
    }
  }))
  app.post('/sources/:id/toggle', req => write(services, 'TOGGLE_SOURCE', 'source', async db => {
    const id = routeId(req.params)
    const old = required((await db.select().from(sources).where(eq(sources.id, id)).for('update'))[0])
    const [updated] = await db.update(sources).set({ status: old.status === 'ENABLED' ? 'DISABLED' : 'ENABLED' }).where(eq(sources.id, id)).returning()
    return sourceDto(updated)
  }))
  app.post('/sources/:id/rotate-key', req => write(services, 'ROTATE_KEY', 'source', async db => {
    const id = routeId(req.params)
    const apiKey = newKey('hrmc_src_')
    required((await db.update(sources).set({ apiKeyHash: hashKey(apiKey), apiKeyPrefix: apiKey.slice(0, 16) }).where(eq(sources.id, id)).returning())[0])
    return { id, apiKey }
  }))

  app.get('/consumers', async () => (await db.select().from(consumers).orderBy(consumers.code)).map(consumerDto))
  function saveConsumer(body: unknown, id?: string) {
    return write(services, id ? 'UPDATE_CONSUMER' : 'CREATE_CONSUMER', 'consumer', async db => {
      const old = id ? required((await db.select().from(consumers).where(eq(consumers.id, id)).for('update'))[0]) : undefined
      const input = consumerInput.parse({ ...old, ...jsonObject.parse(body) })
      if (old && input.code !== old.code) fail('INVALID_CODE', '已绑定的编码不可修改')
      const agent = input.consumerType === 'AGENT'
      const mcpApiKey = agent && !old?.mcpApiKeyHash ? newKey('hrmc_mcp_') : undefined
      const signingSecret = old ? undefined : newKey('sig_')
      const values = { ...input, mcpScopes: agent ? input.mcpScopes : [],
        mcpApiKeyHash: mcpApiKey ? hashKey(mcpApiKey) : agent ? old?.mcpApiKeyHash : null,
        mcpApiKeyPrefix: mcpApiKey?.slice(0, 16) ?? (agent ? old?.mcpApiKeyPrefix : null),
        signingSecretEncrypted: old?.signingSecretEncrypted ?? encrypt(signingSecret!, key) }
      const [row] = old ? await db.update(consumers).set(values).where(eq(consumers.id, old.id)).returning()
        : await db.insert(consumers).values(values).returning()
      return { ...consumerDto(row), signingSecret, mcpApiKey }
    })
  }
  app.post('/consumers', async (req, reply) => reply.code(201).send(await saveConsumer(req.body)))
  app.patch('/consumers/:id', req => saveConsumer(req.body, routeId(req.params)))
  app.post('/consumers/:id/rotate-secret', req => write(services, 'ROTATE_SECRET', 'consumer', async db => {
    const { kind } = z.object({ kind: z.enum(['mcp', 'signing']) }).parse(req.body)
    const id = routeId(req.params)
    const row = required((await db.select().from(consumers).where(eq(consumers.id, id)).for('update'))[0])
    if (kind === 'mcp' && row.consumerType !== 'AGENT') fail('INVALID_CONSUMER', '仅 AGENT 可签发 MCP Key')
    const secret = newKey(kind === 'mcp' ? 'hrmc_mcp_' : 'sig_')
    await db.update(consumers).set(kind === 'signing' ? { signingSecretEncrypted: encrypt(secret, key) }
      : { mcpApiKeyHash: hashKey(secret), mcpApiKeyPrefix: secret.slice(0, 16) }).where(eq(consumers.id, id))
    return { id, secret }
  }))

  app.get('/events', () => listDefinitions(db))
  app.get('/events/:id', async req => required((await listDefinitions(db, eq(defs.id, routeId(req.params))))[0]))
  async function saveDefinition(body: unknown, id?: string) {
    const saved = await write(services, id ? 'UPDATE_EVENT' : 'CREATE_EVENT', 'event', async db => {
      const old = id ? required((await db.select().from(defs).where(eq(defs.id, id)).for('update'))[0]) : undefined
      const fields = jsonObject.parse(body)
      const parsed = (old ? defUpdateInput : defInput).safeParse({ ...old, ...fields })
      if (!parsed.success) {
        if (parsed.error.issues.some(issue => issue.path[0] === 'retentionDays'))
          fail('VALIDATION_ERROR', '过期时间须为 1 至 36500 天的整数', parsed.error.issues)
        throw parsed.error
      }
      const { sourceCode, sourceId, ...input } = parsed.data
      if (!input.category) fail('INVALID_CATEGORY', '业务域不能为空')
      if (old && input.eventType !== old.eventType) fail('INVALID_CODE', '事件类型不可修改')
      const binding = sourceCode ? required((await db.select().from(sources).where(eq(sources.code, sourceCode)))[0]).id
        : fields.sourceCode === null ? null : sourceId
      const values = { ...input, sourceId: binding }
      const [row] = old ? await db.update(defs).set(values).where(eq(defs.id, old.id)).returning()
        : await db.insert(defs).values(values).returning()
      if (!old) {
        const version = versionInput.parse({ jsonSchema: { type: 'object' }, ...fields })
        await insertVersion(db, row.id, 'v1', version)
      }
      const definition = required((await listDefinitions(db, eq(defs.id, row.id)))[0])
      return { id: row.id, definition, shortened: old && values.retentionDays < old.retentionDays }
    })
    if (saved.shortened) triggerRetentionCleanup()
    return saved.definition
  }
  app.post('/events', async (req, reply) => reply.code(201).send(await saveDefinition(req.body)))
  app.patch('/events/:id', req => saveDefinition(req.body, routeId(req.params)))
  app.post('/events/:id/schemas', req => write(services, 'PUBLISH_SCHEMA', 'event', async db => {
    const id = routeId(req.params)
    required((await db.select().from(defs).where(eq(defs.id, id)).for('update'))[0])
    const input = versionInput.parse(req.body)
    const existing = await db.select({ version: schemas.version }).from(schemas).where(eq(schemas.eventId, id))
    const next = input.version ?? 'v' + (Math.max(0, ...existing.map(v => Number(v.version.slice(1)) || 0)) + 1)
    await insertVersion(db, id, next, input)
    await db.update(defs).set({ activeSchemaVersion: next }).where(eq(defs.id, id))
    return { id, version: next }
  }))

  app.get('/subscriptions', () => listSubscriptions(db))
  function saveSub(body: unknown, id?: string) {
    return write(services, id ? 'UPDATE_SUBSCRIPTION' : 'CREATE_SUBSCRIPTION', 'subscription', async db => {
      const old = id ? required((await db.select().from(subs).where(eq(subs.id, id)).for('update'))[0]) : undefined
      const fields = jsonObject.parse(body)
      const input = subInput.parse({ ...old, filterExpr: old?.filterExpr ?? '', ...fields,
        retryPolicy: { ...old?.retryPolicy, ...jsonObject.parse(fields.retryPolicy ?? {}) } })
      const sink = sinks.get(input.sinkType)
      parseFilter(input.filterExpr)
      const { full, publicFields, encrypted } = updateConfig(old?.sinkConfigPublic ?? {}, old?.sinkConfigEncrypted ?? null, input.sinkConfig, key)
      if (full.timeout === null || full.timeout === '') {
        delete full.timeout
        delete publicFields.timeout
      }
      sink.validateConfig(full)
      const consumerId = input.consumerCode ? required((await db.select().from(consumers).where(eq(consumers.code, input.consumerCode)))[0]).id : required(input.consumerId)
      const eventId = input.eventType ? required((await db.select().from(defs).where(eq(defs.eventType, input.eventType)))[0]).id : required(input.eventId)
      const values = { name: input.name, description: input.description, eventId, consumerId, sinkType: input.sinkType,
        status: input.status, filterExpr: input.filterExpr, retryPolicy: input.retryPolicy,
        sinkConfigPublic: { method: 'POST', ...publicFields }, sinkConfigEncrypted: encrypted }
      const [row] = old ? await db.update(subs).set(values).where(eq(subs.id, old.id)).returning() : await db.insert(subs).values(values).returning()
      return required((await listSubscriptions(db, eq(subs.id, row.id)))[0])
    })
  }
  app.post('/subscriptions', async (req, reply) => reply.code(201).send(await saveSub(req.body)))
  app.patch('/subscriptions/:id', req => saveSub(req.body, routeId(req.params)))
  const transitions = { approve: ['PENDING_APPROVAL', 'ACTIVE'], reject: ['PENDING_APPROVAL', 'REJECTED'],
    pause: ['ACTIVE', 'PAUSED'], resume: ['PAUSED', 'ACTIVE'] } as const
  for (const action of Object.keys(transitions) as (keyof typeof transitions)[]) {
    app.post('/subscriptions/:id/' + action, req => write(services, action.toUpperCase() + '_SUBSCRIPTION', 'subscription', async db => {
      const id = routeId(req.params)
      const decision = z.object({ approved: z.boolean().optional() }).parse(req.body ?? {})
      const [from, status] = transitions[action === 'approve' && decision.approved === false ? 'reject' : action]
      const [row] = await db.update(subs).set({ status, ...(from === 'PENDING_APPROVAL' && { approvedBy: 'admin', approvedAt: new Date().toISOString() }) })
        .where(and(eq(subs.id, id), eq(subs.status, from))).returning({ id: subs.id })
      if (!row) {
        required((await db.select().from(subs).where(eq(subs.id, id)))[0])
        fail('INVALID_STATE', '当前状态无法进行此操作')
      }
      return { id, status }
    }))
  }
}
async function insertVersion(db: Db, eventId: string, version: string, input: z.infer<typeof versionInput>) {
  const result = validatePayload(input.jsonSchema, input.samplePayload, 'STRICT')
  if (!result.allowed) fail('INVALID_SAMPLE', '示例与 Schema 不符', result.errors)
  await db.insert(schemas).values({ ...input, version, eventId })
}
