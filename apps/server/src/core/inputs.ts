import { z } from 'zod'
import type { JsonObject, Schema } from '@hrmc/shared'
import { isObject } from '@hrmc/shared'

export const jsonObject = z.custom<JsonObject>(isObject, '需要 JSON 对象')
export const schemaObject = z.custom<Schema>(isObject, '需要 JSON Schema 对象')
export const eventType = z.string().min(1).max(128)
export const publishInput = z.object({
  eventType, data: jsonObject, schemaVersion: z.string().min(1).max(32).optional(),
  subject: z.string().max(255).optional(), idempotencyKey: z.string().min(1).max(255).optional(),
  parentId: z.string().min(1).max(64).optional(), traceId: z.string().min(1).max(64).optional(),
  occurredAt: z.string().datetime({ offset: true }).optional(),
})
