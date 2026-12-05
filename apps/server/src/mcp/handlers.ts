import { and, eq } from 'drizzle-orm'
import { object, toolScopes, validatePayload, type JsonObject, type Schema, type ToolName } from '@hrmc/shared'
import type { Services } from '../db/client'
import { eventDefinitions as defs, eventSchemaVersions as versions, eventSources as sources, auditLogs } from '../db/schema'
import { requireAgent, type Actor } from '../core/auth'
import { fail, failure, required } from '../core/errors'
import { publish } from '../core/ingestService'

const text = { type: 'string', minLength: 1 }
export const toolSchemas: Record<ToolName, Schema> = {
  list_event_catalog: object({ category: text, keyword: text }, []),
  get_event_schema: object({ eventType: text, version: text }, ['eventType']),
  publish_event: object({ eventType: text, data: { type: 'object' }, subject: text, idempotencyKey: text, parentId: text }, ['eventType', 'data']),
}
export const catalogUri = 'hrmc://catalog/events'
async function audited<T>(services: Services, actor: Actor, action: string, resource: string, run: () => Promise<T>) {
  let result = 'OK'
  try {
    requireAgent(actor)
    return await run()
  } catch (error) {
    result = failure(error).body.error.code
    throw error
  } finally {
    await services.db.insert(auditLogs).values({ actor: actor.code, action: action.slice(0, 64),
      resourceType: 'mcp', resourceId: resource.slice(0, 128), diff: { result } })
  }
}
async function execute(services: Services, actor: Actor, name: string, args: JsonObject) {
  if (!Object.hasOwn(toolSchemas, name)) fail('NOT_FOUND', '未知 MCP 工具')
  const tool = name as ToolName
  if (!actor.mcpScopes.includes(toolScopes[tool])) fail('FORBIDDEN', '缺少权限 ' + toolScopes[tool])
  const check = validatePayload(toolSchemas[tool], args, 'STRICT')
  if (!check.allowed) fail('INVALID_ARGUMENT', '工具参数无效', check.errors)
  const db = services.db
  if (tool === 'list_event_catalog') {
    const rows = await db.select({ eventType: defs.eventType, name: defs.name, description: defs.description,
      category: defs.category, activeSchemaVersion: defs.activeSchemaVersion }).from(defs).where(eq(defs.status, 'ACTIVE')).orderBy(defs.eventType)
    return rows.filter(d => (!args.category || d.category === args.category) &&
      [d.eventType, d.name, d.description].join(' ').toLowerCase().includes(String(args.keyword ?? '').toLowerCase()))
  }
  const [def] = await db.select().from(defs).where(and(eq(defs.eventType, String(args.eventType)), eq(defs.status, 'ACTIVE')))
  required(def, '已开放的事件')
  if (tool === 'get_event_schema') {
    const [schema] = await db.select().from(versions).where(and(eq(versions.eventId, def.id),
      eq(versions.version, String(args.version ?? def.activeSchemaVersion))))
    if (!schema) fail('SCHEMA_NOT_FOUND', '找不到指定版本')
    return { eventType: def.eventType, version: schema.version, jsonSchema: schema.jsonSchema, samplePayload: schema.samplePayload, changelog: schema.changelog }
  }
  const [source] = await db.select().from(sources).where(eq(sources.code, actor.code))
  if (!source || source.pluginType !== 'mcp' || def.sourceId !== source.id) fail('FORBIDDEN', '该身份无权代表此事件源发布')
  return publish(services, source, args, true)
}

export function callTool(services: Services, actor: Actor, tool: string, args: JsonObject) {
  return audited(services, actor, tool, String(args.eventType ?? 'catalog'), () => execute(services, actor, tool, args))
}
export function readResource(services: Services, actor: Actor, uri: string) {
  return audited(services, actor, 'read_resource', uri, async () => {
    if (uri === catalogUri) return execute(services, actor, 'list_event_catalog', {})
    if (uri.startsWith(catalogUri + '/')) return execute(services, actor, 'get_event_schema', { eventType: uri.slice(catalogUri.length + 1) })
    fail('NOT_FOUND', 'MCP 资源不存在')
  })
}
export function discover<T>(services: Services, actor: Actor, name: string, response: T, catalog = false) {
  return audited(services, actor, name, 'catalog', async () => {
    if (catalog && !actor.mcpScopes.includes('catalog:read')) fail('FORBIDDEN', '缺少权限 catalog:read')
    return response
  })
}
