import { asc, desc, eq, inArray, type SQL } from 'drizzle-orm'
import type { Consumer, Delivery, EventDefinition, EventInstance, EventSource, RuntimeState, Subscription } from '@hrmc/shared'
import { database, transaction, type Db, type Services } from '../db/client'
import { eventDefinitions as defs, eventSources as sources, eventConsumers as consumers, eventSchemaVersions as versions,
  eventSubscriptions as subs, eventInstances as instances, eventDeliveries as deliveries, eventDeliveryAttempts as attempts,
  auditLogs } from '../db/schema'
import { mask } from './secretConfig'

const iso = (date: string) => new Date(date).toISOString()
export function sourceDto(row: typeof sources.$inferSelect): EventSource & { description: string } {
  const { id, name, code, sourceKind, status, configPublic, apiKeyPrefix } = row
  return { id, name, code, sourceKind, status, description: row.description, pluginType: row.pluginType as EventSource['pluginType'],
    config: configPublic, apiKeyPrefix: apiKeyPrefix ?? undefined }
}
export function consumerDto(row: typeof consumers.$inferSelect): Consumer & { description: string } {
  const { id, name, code, consumerType, ownerName, ownerContact, rateLimitPerMin, status, mcpScopes } = row
  return { id, name, code, consumerType, ownerName, ownerContact, rateLimitPerMin, status, mcpScopes, description: row.description,
    mcpKeyPrefix: row.mcpApiKeyPrefix ?? undefined, signingSecretPrefix: mask }
}
export async function listDefinitions(db: Db, filter?: SQL): Promise<EventDefinition[]> {
  const rows = await db.select({ def: defs, sourceCode: sources.code }).from(defs)
    .leftJoin(sources, eq(sources.id, defs.sourceId)).where(filter).orderBy(asc(defs.createdAt), asc(defs.eventType))
  const schemas = await db.select().from(versions).where(inArray(versions.eventId, rows.map(r => r.def.id)))
    .orderBy(asc(versions.createdAt), asc(versions.version))
  return rows.map(({ def, sourceCode }) => ({ ...def, sourceCode: sourceCode ?? '',
    versions: schemas.filter(s => s.eventId === def.id).map(s => ({ ...s, createdAt: iso(s.createdAt) })) }))
}
export async function listSubscriptions(db: Db, filter?: SQL): Promise<Subscription[]> {
  const rows = await db.select({ sub: subs, consumerCode: consumers.code, eventType: defs.eventType }).from(subs)
    .innerJoin(consumers, eq(consumers.id, subs.consumerId)).innerJoin(defs, eq(defs.id, subs.eventId))
    .where(filter).orderBy(asc(subs.createdAt), asc(subs.name))
  return rows.map(({ sub, consumerCode, eventType }) => ({
    id: sub.id, name: sub.name, description: sub.description, consumerCode, eventType, sinkType: sub.sinkType as Subscription['sinkType'],
    sinkConfig: sub.sinkConfigPublic, filterExpr: sub.filterExpr ?? '', retryPolicy: sub.retryPolicy, status: sub.status,
  }))
}
export function instanceDto(row: typeof instances.$inferSelect): EventInstance {
  return { id: row.id, eventType: row.eventType, data: row.payload, schemaVersion: row.schemaVersion, sourceCode: row.sourceCode,
    subject: row.subject ?? undefined, idempotencyKey: row.idempotencyKey ?? undefined, parentId: row.parentId ?? undefined,
    traceId: row.traceId, hopCount: row.hopCount, occurredAt: iso(row.occurredAt), receivedAt: iso(row.receivedAt),
    validationStatus: row.validationStatus, validationErrors: row.validationErrors ?? [], isReplay: row.isReplay,
    replayedFromEventId: row.replayedFromEventId ?? undefined }
}
export async function listInstances(db: Db, filter?: SQL, limit?: number, offset = 0) {
  const query = db.select().from(instances).where(filter).orderBy(desc(instances.receivedAt), desc(instances.id)).offset(offset)
  return (await (limit === undefined ? query : query.limit(limit))).map(instanceDto)
}
export async function listDeliveries(db: Db, filter?: SQL, limit?: number, offset = 0): Promise<Delivery[]> {
  const query = db.select({ d: deliveries, consumerCode: consumers.code }).from(deliveries)
    .innerJoin(subs, eq(subs.id, deliveries.subscriptionId)).innerJoin(consumers, eq(consumers.id, subs.consumerId))
    .where(filter).orderBy(desc(deliveries.createdAt), desc(deliveries.id)).offset(offset)
  const rows = await (limit === undefined ? query : query.limit(limit))
  const history = await db.select().from(attempts).where(inArray(attempts.deliveryId, rows.map(r => r.d.id)))
    .orderBy(asc(attempts.attemptNo))
  const grouped = new Map<string, Delivery['attempts']>()
  for (const a of history) {
    const group = grouped.get(a.deliveryId) ?? []
    group.push({ ...a, httpStatus: a.httpStatus ?? 0, responseBody: a.responseBody ?? '', attemptedAt: iso(a.attemptedAt) })
    grouped.set(a.deliveryId, group)
  }
  return rows.map(({ d, consumerCode }) => ({ ...d, eventId: d.eventInstanceId, consumerCode, lastError: d.lastError ?? undefined,
    deliveredPayloadSnapshot: d.deliveredPayloadSnapshot ?? undefined, createdAt: iso(d.createdAt), attempts: grouped.get(d.id) ?? [] }))
}
export async function listAudits(db: Db, limit = 200) {
  return (await db.select().from(auditLogs).orderBy(desc(auditLogs.id)).limit(limit)).map(a => ({
    ...a, id: String(a.id), result: String(a.diff.result ?? 'OK'), createdAt: iso(a.createdAt),
  }))
}
export async function bootstrap(services: Services): Promise<RuntimeState> {
  return transaction(services.pool, async client => {
    const db = database(client)
    const recent = await listInstances(db, undefined, 200)
    return {
      instances: recent, sources: (await db.select().from(sources).orderBy(sources.createdAt, sources.code)).map(sourceDto),
      definitions: await listDefinitions(db), consumers: (await db.select().from(consumers).orderBy(consumers.code)).map(consumerDto),
      subscriptions: await listSubscriptions(db), deliveries: await listDeliveries(db, inArray(deliveries.eventInstanceId, recent.map(r => r.id))),
      auditLogs: await listAudits(db),
    }
  }, true)
}
