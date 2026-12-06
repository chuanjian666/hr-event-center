import { and, count, eq, gte, inArray, lte, ne } from 'drizzle-orm'
import { evaluateFilter, guardLineage, validatePayload, type BatchPublishResult, type JsonObject, type Preview,
  type PublishRequest, type PublishResult } from '@hrmc/shared'
import type pg from 'pg'
import { z } from 'zod'
import { database, transaction, type Db, type Services } from '../db/client'
import { eventDefinitions as defs, eventSources as sources, eventSchemaVersions as versions, eventSubscriptions as subs,
  eventConsumers as consumers, eventInstances as instances, eventDeliveries as deliveries, auditLogs } from '../db/schema'
import { enqueue } from './deliveryWorker'
import { fail, failure, pgError, required } from './errors'
import { id } from './id'
import { publishInput } from './inputs'
import { listInstances } from './stateMapper'

type Source = typeof sources.$inferSelect
type Definition = typeof defs.$inferSelect

async function definition(db: Db, type: string) {
  const [def] = await db.select().from(defs).where(eq(defs.eventType, type))
  return required(def, '事件定义')
}
async function plan(db: Db, def: Definition, input: PublishRequest, target?: string) {
  const version = input.schemaVersion ?? def.activeSchemaVersion
  const [schema] = await db.select().from(versions).where(and(eq(versions.eventId, def.id), eq(versions.version, version)))
  if (!schema) fail('SCHEMA_NOT_FOUND', '找不到 Schema 版本 ' + version)
  const validation = validatePayload(schema.jsonSchema, input.data, def.validationMode)
  const subscriptions = await db.select({ sub: subs, consumerCode: consumers.code }).from(subs)
    .innerJoin(consumers, eq(consumers.id, subs.consumerId)).where(and(eq(subs.eventId, def.id), eq(subs.status, 'ACTIVE'),
      eq(consumers.status, 'ACTIVE'), target ? eq(subs.id, target) : undefined))
  if (target && !subscriptions.length) fail('INVALID_TARGET', '目标订阅与事件不匹配或未生效')
  const routes = subscriptions.map(({ sub, consumerCode }) => {
    const base = { subscriptionId: sub.id, consumerCode, maxAttempts: sub.retryPolicy.maxAttempts }
    try {
      const matched = evaluateFilter(sub.filterExpr ?? '', input.data)
      return { ...base, matched, reason: matched ? '路由命中' : 'CEL 返回 false · ' + sub.filterExpr }
    } catch (error) {
      return { ...base, matched: false, reason: (error as Error).message }
    }
  })
  return { validation, routes }
}
export async function dryRun(db: Db, input: PublishRequest): Promise<Preview> {
  return plan(db, await definition(db, input.eventType), input)
}
async function duplicate(db: Db, source: Source, input: PublishRequest): Promise<PublishResult | undefined> {
  if (!input.idempotencyKey) return
  const [event] = await db.select().from(instances).where(and(eq(instances.sourceCode, source.code),
    eq(instances.eventType, input.eventType), eq(instances.idempotencyKey, input.idempotencyKey), eq(instances.isReplay, false)))
  if (!event) return
  const [matches] = await db.select({ total: count() }).from(deliveries).where(and(eq(deliveries.eventInstanceId, event.id),
    ne(deliveries.deliveryStatus, 'FILTERED_OUT')))
  return { eventId: event.id, traceId: event.traceId, hopCount: event.hopCount, validationStatus: event.validationStatus,
    deduplicated: true, matchedSubscriptions: matches.total }
}
async function insertEvent(services: Services, client: pg.PoolClient, source: Source, input: PublishRequest,
  replay?: { original: string; target?: string }, requireMcpBinding = false): Promise<PublishResult> {
  const db = database(client)
  const def = await definition(db, input.eventType)
  if (def.status !== 'ACTIVE' || source.status !== 'ENABLED') fail('SOURCE_DISABLED', '事件定义或来源未启用')
  if ((requireMcpBinding || def.sourceId) && def.sourceId !== source.id) fail('FORBIDDEN', '该身份无权发布此事件')
  if (!replay) {
    const existing = await duplicate(db, source, input)
    if (existing) return existing
  }
  let history: Awaited<ReturnType<typeof listInstances>> = []
  if (input.parentId) {
    const [parent] = await db.select({ traceId: instances.traceId }).from(instances).where(eq(instances.id, input.parentId))
    if (parent) history = await listInstances(db, eq(instances.traceId, parent.traceId))
  }
  const lineage = guardLineage(history, { ...input, sourceCode: source.code, maxHops: def.maxHops }, () => id('trace'))
  const { validation, routes } = await plan(db, def, input, replay?.target)
  if (!validation.allowed) fail('SCHEMA_VALIDATION_FAILED', '事件参数未通过 STRICT 校验', validation.errors)
  const eventId = id('evt')
  const schemaVersion = input.schemaVersion ?? def.activeSchemaVersion
  const occurredAt = input.occurredAt ?? new Date().toISOString()
  const subject = input.subject || undefined
  await db.insert(instances).values({ ...lineage, id: eventId, eventId: def.id, eventType: def.eventType, schemaVersion,
    sourceId: source.id, sourceCode: source.code, subject, parentId: input.parentId, idempotencyKey: input.idempotencyKey,
    payload: input.data, validationStatus: validation.status, validationErrors: validation.errors, isReplay: !!replay,
    replayedFromEventId: replay?.original, occurredAt })
  const snapshot: JsonObject = { specversion: '1.0', id: eventId, source: source.code, type: def.eventType,
    ...(subject && { subject }), time: occurredAt, datacontenttype: 'application/json', schemaversion: schemaVersion,
    traceid: lineage.traceId, ...(input.parentId && { parentid: input.parentId }), hopcount: lineage.hopCount,
    ...(input.idempotencyKey && { idempotencykey: input.idempotencyKey }), data: input.data }
  for (const route of routes) {
    const deliveryId = id('dlv')
    await db.insert(deliveries).values({ id: deliveryId, subscriptionId: route.subscriptionId, eventInstanceId: eventId,
      maxAttempts: route.maxAttempts, deliveryStatus: route.matched ? 'PENDING' : 'FILTERED_OUT',
      deliveredPayloadSnapshot: route.matched ? snapshot : null, lastError: route.matched ? null : route.reason })
    if (route.matched) await enqueue(services.boss, client, deliveryId)
  }
  return { eventId, ...lineage, validationStatus: validation.status, deduplicated: false, matchedSubscriptions: routes.filter(r => r.matched).length }
}

export async function publish(services: Services, source: Source, body: unknown, requireMcpBinding = false) {
  const input = publishInput.parse(body)
  try {
    return await transaction(services.pool, client => insertEvent(services, client, source, input, undefined, requireMcpBinding))
  } catch (error) {
    const dbError = pgError(error)
    if (dbError?.code === '23505' && dbError.constraint === 'uq_event_instances_idempotency') {
      const existing = await duplicate(services.db, source, input)
      if (existing) return existing
    }
    throw error
  }
}
export async function publishBatch(services: Services, source: Source, events: unknown[]): Promise<BatchPublishResult> {
  if (events.length > 100) fail('BATCH_TOO_LARGE', '每批最多 100 条事件')
  const results: BatchPublishResult = []
  for (const input of events) {
    try { results.push({ ok: true, result: await publish(services, source, input) }) }
    catch (error) { results.push({ ok: false, ...failure(error).body }) }
  }
  return results
}
export const replayInput = z.object({
  eventIds: z.array(z.string().min(1)).min(1).optional(), eventType: z.string().optional(),
  from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional(),
  subscriptionId: z.string().uuid().optional(),
}).strict().refine(b => b.eventIds || (b.from && b.to), '请提供事件 ID 列表或时间范围')
export async function replayEvents(services: Services, body: unknown) {
  const input = replayInput.parse(body)
  return transaction(services.pool, async client => {
    const db = database(client)
    const rows = await db.select({ event: instances, source: sources }).from(instances).innerJoin(sources, eq(sources.id, instances.sourceId))
      .where(and(input.eventIds ? inArray(instances.id, input.eventIds) : eq(instances.isReplay, false),
        input.from ? gte(instances.receivedAt, input.from) : undefined, input.to ? lte(instances.receivedAt, input.to) : undefined,
        input.eventType ? eq(instances.eventType, input.eventType) : undefined)).orderBy(instances.receivedAt, instances.id)
    if (input.eventIds && rows.length !== new Set(input.eventIds).size) fail('NOT_FOUND', '重放列表中存在未知事件')
    const results = []
    for (const { event, source } of rows) {
      results.push(await insertEvent(services, client, source, { eventType: event.eventType, data: event.payload,
        schemaVersion: event.schemaVersion, subject: event.subject ?? undefined, occurredAt: new Date(event.occurredAt).toISOString(),
        idempotencyKey: event.idempotencyKey ?? undefined }, { original: event.id, target: input.subscriptionId }))
    }
    await db.insert(auditLogs).values({ actor: 'admin', action: 'REPLAY_EVENTS', resourceType: 'event', resourceId: input.subscriptionId ?? 'all',
      diff: { count: results.length } })
    return results
  })
}
