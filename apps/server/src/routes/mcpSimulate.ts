import { z } from 'zod'
import { eq } from 'drizzle-orm'
import type { FastifyInstance } from 'fastify'
import type { Services } from '../db/client'
import { eventConsumers } from '../db/schema'
import { required } from '../core/errors'
import { jsonObject } from '../core/inputs'
import { callTool, readResource } from '../mcp/handlers'

export function simulatorRoutes(app: FastifyInstance, services: Services) {
  async function actor(code: string) {
    return required((await services.db.select().from(eventConsumers).where(eq(eventConsumers.code, code)))[0], '消费者')
  }
  app.post('/mcp/simulate/tool', async req => {
    const input = z.object({ actor: z.string(), tool: z.string(), args: jsonObject.default({}) }).parse(req.body)
    return callTool(services, await actor(input.actor), input.tool, input.args)
  })
  app.post('/mcp/simulate/resource', async req => {
    const input = z.object({ actor: z.string(), uri: z.string() }).parse(req.body)
    return readResource(services, await actor(input.actor), input.uri)
  })
}
