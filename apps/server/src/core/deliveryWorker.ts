import type pg from 'pg'
import { and, eq, isNull, lte, or, sql } from 'drizzle-orm'
import type PgBoss from 'pg-boss'
import { database, transaction, type Services } from '../db/client'
import { eventDeliveries as deliveries, eventDeliveryAttempts as attempts, auditLogs, eventSubscriptions as subs, eventConsumers as consumers } from '../db/schema'
import { decrypt } from './crypto'
import { fail, required } from './errors'
import { readConfig } from './secretConfig'
import { sinks } from '../plugins/registry'

const queue = 'deliver-webhook'
export async function enqueue(boss: PgBoss, client: pg.PoolClient, deliveryId: string, startAfter?: Date) {
  const jobId = await boss.send(queue, { deliveryId }, {
    startAfter, db: { executeSql: (sql, params) => client.query(sql, params) },
    retryLimit: 10, retryDelay: 5,
  })
  if (!jobId) throw new Error('Delivery job was not persisted')
}
async function attemptDelivery(services: Services, id: string) {
  const { pool, boss, config } = services
  await transaction(pool, async client => {
    const db = database(client)
    const [row] = await db.select({ delivery: deliveries, sub: subs, consumer: consumers }).from(deliveries)
      .innerJoin(subs, eq(subs.id, deliveries.subscriptionId)).innerJoin(consumers, eq(consumers.id, subs.consumerId))
      .where(and(eq(deliveries.id, id), or(isNull(deliveries.nextRetryAt), lte(deliveries.nextRetryAt, sql`clock_timestamp()`))))
      .for('update', { of: deliveries })
    if (!row) return
    const { delivery, sub, consumer } = row
    if (!['PENDING', 'RETRYING'].includes(delivery.deliveryStatus)) return
    const attemptNo = delivery.attemptCount + 1
    const start = Date.now()
    const result = await sinks.get(sub.sinkType).deliver({
      id, snapshot: required(delivery.deliveredPayloadSnapshot), attempt: attemptNo,
      signingSecret: decrypt(consumer.signingSecretEncrypted, config.ENCRYPTION_KEY),
      timeoutMs: sub.retryPolicy.timeoutMs, allowPrivate: config.WEBHOOK_ALLOW_PRIVATE_URLS === 'true',
    }, readConfig(sub.sinkConfigPublic, sub.sinkConfigEncrypted, config.ENCRYPTION_KEY))
    const latencyMs = Date.now() - start
    const retry = result.retryable && attemptNo < delivery.maxAttempts
    const delay = Math.max(1, Math.round(sub.retryPolicy.initialDelaySec * sub.retryPolicy.backoffMultiplier ** (attemptNo - 1)))
    const next = retry ? new Date(Date.now() + delay * 1000) : undefined
    await db.insert(attempts).values({ deliveryId: id, attemptNo, httpStatus: result.status,
      errorMessage: result.error, responseBody: result.responseBody, latencyMs })
    await db.update(deliveries).set({ deliveryStatus: result.error === null ? 'DELIVERED' : retry ? 'RETRYING' : 'DLQ',
      nextRetryAt: next?.toISOString() ?? null, attemptCount: attemptNo, lastHttpStatus: result.status,
      lastLatencyMs: latencyMs, lastError: result.error }).where(eq(deliveries.id, id))
    if (next) await enqueue(boss, client, id, next)
  })
}
export async function startWorker(services: Services) {
  await services.boss.createQueue(queue)
  await services.boss.work<{ deliveryId: string }>(queue, { pollingIntervalSeconds: 0.5 }, async jobs => {
    for (const job of jobs) await attemptDelivery(services, job.data.deliveryId)
  })
}
export async function retryDelivery(services: Services, id: string) {
  await transaction(services.pool, async client => {
    const db = database(client)
    const d = required((await db.select().from(deliveries).where(eq(deliveries.id, id)).for('update'))[0])
    if (!['FAILED', 'DLQ'].includes(d.deliveryStatus)) fail('INVALID_STATE', '仅可重试失败的投递')
    await db.update(deliveries).set({ deliveryStatus: 'PENDING', nextRetryAt: null,
      maxAttempts: Math.max(d.maxAttempts, d.attemptCount + 1) }).where(eq(deliveries.id, id))
    await enqueue(services.boss, client, id)
    await db.insert(auditLogs).values({ actor: 'admin', action: 'RETRY_DELIVERY', resourceType: 'delivery', resourceId: id })
  })
  return { deliveryId: id, deliveryStatus: 'PENDING' }
}
