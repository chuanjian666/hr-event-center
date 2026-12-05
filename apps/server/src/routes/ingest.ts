import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import type { Services } from '../db/client'
import { authenticateSource } from '../core/auth'
import { jsonObject } from '../core/inputs'
import { publish, publishBatch } from '../core/ingestService'

export function ingestRoutes(app: FastifyInstance, services: Services) {
  app.post('/api/v1/events/publish', async (req, reply) => {
    const source = await authenticateSource(services.db, req.headers.authorization)
    const body = { ...jsonObject.parse(req.body) }
    for (const [header, field] of [['idempotency-key', 'idempotencyKey'], ['x-parent-id', 'parentId'], ['x-trace-id', 'traceId']]) {
      const value = req.headers[header]
      if (value !== undefined) body[field] = z.string().parse(value)
    }
    const result = await publish(services, source, body)
    return reply.code(result.deduplicated ? 200 : 202).send(result)
  })
  // find-my-way escapes a literal colon with a second colon.
  app.post('/api/v1/events/publish::batch', async (req, reply) => {
    const source = await authenticateSource(services.db, req.headers.authorization)
    const { events } = z.object({ events: z.array(z.unknown()) }).parse(req.body)
    return reply.code(202).send(await publishBatch(services, source, events))
  })
}
