import type { FastifyInstance } from 'fastify'
import { and, eq, gte, lte, inArray } from 'drizzle-orm'
import { evaluateFilter } from '@hrmc/shared'
import { z } from 'zod'
import type { Services } from '../db/client'
import { eventDefinitions as defs, eventSources as sources, eventInstances as instances, eventDeliveries as deliveries } from '../db/schema'
import { requireAdmin } from '../core/auth'
import { jsonObject, publishInput } from '../core/inputs'
import { bootstrap, listInstances, listDeliveries, listAudits } from '../core/stateMapper'
import { dryRun, publish, replayEvents } from '../core/ingestService'
import { required } from '../core/errors'
import { retryDelivery } from '../core/deliveryWorker'
import { sources as sourcePlugins } from '../plugins/registry'
import { configurationRoutes, routeId } from './configuration'
import { simulatorRoutes } from './mcpSimulate'

const page = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(1000).default(200) })
export function controlPlaneRoutes(app: FastifyInstance, services: Services, triggerRetentionCleanup: () => void) {
  app.addHook('onRequest', async req => requireAdmin(services.config.ADMIN_TOKEN, req.headers.authorization))
  configurationRoutes(app, services, triggerRetentionCleanup)
  simulatorRoutes(app, services)
  const { db } = services
  app.get('/bootstrap', async () => ({ state: await bootstrap(services), meta: {
    mode: 'http', supportedSourcePlugins: sourcePlugins.list().map(p => p.type), adminAuthRequired: !!services.config.ADMIN_TOKEN,
  } }))
  app.post('/events/:id/playground', async req => {
    const def = required((await db.select().from(defs).where(eq(defs.id, routeId(req.params))))[0])
    const input = publishInput.extend({ send: z.boolean().default(false) }).parse({ ...jsonObject.parse(req.body), eventType: def.eventType })
    const preview = await dryRun(db, input)
    if (!input.send) return preview
    const source = required((await db.select().from(sources).where(eq(sources.id, required(def.sourceId, '绑定事件源'))))[0])
    return { preview, publishResult: await publish(services, source, input) }
  })
  app.post('/subscriptions/preview-filter', async req => {
    const { filterExpr, data } = z.object({ filterExpr: z.string(), data: jsonObject }).parse(req.body)
    return { matched: evaluateFilter(filterExpr, data) }
  })
  app.get('/instances', req => {
    const q = page.extend({ eventType: z.string().optional(), sourceCode: z.string().optional(), subject: z.string().optional(),
      traceId: z.string().optional(), from: z.string().datetime({ offset: true }).optional(), to: z.string().datetime({ offset: true }).optional() }).parse(req.query)
    return listInstances(db, and(q.eventType ? eq(instances.eventType, q.eventType) : undefined, q.sourceCode ? eq(instances.sourceCode, q.sourceCode) : undefined,
      q.subject ? eq(instances.subject, q.subject) : undefined, q.traceId ? eq(instances.traceId, q.traceId) : undefined,
      q.from ? gte(instances.receivedAt, q.from) : undefined, q.to ? lte(instances.receivedAt, q.to) : undefined), q.pageSize, (q.page - 1) * q.pageSize)
  })
  app.get('/instances/:eventId/trace', async req => {
    const { eventId } = z.object({ eventId: z.string() }).parse(req.params)
    const { traceId } = required((await db.select({ traceId: instances.traceId }).from(instances).where(eq(instances.id, eventId)))[0])
    const chain = await listInstances(db, eq(instances.traceId, traceId))
    return { traceId, instances: chain, deliveries: await listDeliveries(db, inArray(deliveries.eventInstanceId, chain.map(e => e.id))) }
  })
  app.get('/deliveries', req => {
    const q = page.extend({ status: z.enum(['PENDING', 'FILTERED_OUT', 'DELIVERED', 'RETRYING', 'FAILED', 'DLQ']).optional(),
      subscriptionId: z.string().uuid().optional(), eventId: z.string().optional() }).parse(req.query)
    return listDeliveries(db, and(q.status ? eq(deliveries.deliveryStatus, q.status) : undefined,
      q.subscriptionId ? eq(deliveries.subscriptionId, q.subscriptionId) : undefined, q.eventId ? eq(deliveries.eventInstanceId, q.eventId) : undefined),
      q.pageSize, (q.page - 1) * q.pageSize)
  })
  app.post('/deliveries/:deliveryId/retry', req => retryDelivery(services, z.object({ deliveryId: z.string() }).parse(req.params).deliveryId))
  app.post('/events/replay', req => replayEvents(services, req.body))
  app.get('/audit-logs', () => listAudits(db))
}
