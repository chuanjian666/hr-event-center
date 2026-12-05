import { eq } from 'drizzle-orm'
import { eventConsumers, eventSources } from '../db/schema'
import type { Db } from '../db/client'
import { fail } from './errors'
import { hashKey, verifyKey } from './crypto'

function bearer(header?: string) {
  return /^Bearer ([^\s]+)$/i.exec(header ?? '')?.[1] ?? fail('UNAUTHORIZED', '需要有效的 Bearer 凭证')
}
export function requireAdmin(token: string, header?: string) {
  if (token && !verifyKey(bearer(header), hashKey(token))) fail('UNAUTHORIZED', '管理员凭证无效')
}
export async function authenticateSource(db: Db, header?: string) {
  const key = bearer(header)
  const [source] = await db.select().from(eventSources).where(eq(eventSources.apiKeyHash, hashKey(key)))
  if (!source?.apiKeyHash || !verifyKey(key, source.apiKeyHash)) fail('UNAUTHORIZED', '事件源凭证无效')
  if (source.pluginType !== 'http_push') fail('FORBIDDEN', '此事件源不能通过 HTTP Push 发布')
  if (source.status !== 'ENABLED') fail('SOURCE_DISABLED', '事件源已停用')
  return source
}
export type Actor = typeof eventConsumers.$inferSelect
export function requireAgent(actor: Actor) {
  if (actor.consumerType !== 'AGENT' || actor.status !== 'ACTIVE') fail('FORBIDDEN', 'MCP 仅向已启用的 AGENT 开放')
}
export async function authenticateAgent(db: Db, header?: string) {
  const key = bearer(header)
  const [actor] = await db.select().from(eventConsumers).where(eq(eventConsumers.mcpApiKeyHash, hashKey(key)))
  if (!actor?.mcpApiKeyHash || !verifyKey(key, actor.mcpApiKeyHash)) fail('UNAUTHORIZED', 'MCP 凭证无效')
  requireAgent(actor)
  return actor
}
