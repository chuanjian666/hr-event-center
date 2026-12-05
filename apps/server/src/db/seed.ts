import pg from 'pg'
import { and, eq } from 'drizzle-orm'
import { onboardingCatalog, scopes, type Consumer } from '@hrmc/shared'
import { loadConfig } from '../config'
import { database, transaction } from './client'
import { runMigrations } from './migrate'
import { eventSources as sources, eventDefinitions as defs, eventSchemaVersions as versions, eventConsumers as consumers, eventSubscriptions as subs } from './schema'
import { encrypt, hashKey, newKey } from '../core/crypto'

export async function runSeed(pool: pg.Pool, key = loadConfig().ENCRYPTION_KEY) {
  return transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hrmc-seed'))")
    const db = database(client)
    const issued: { code: string; kind: string; key: string }[] = []
    for (const [code, name, sourceKind, pluginType] of [
      ['ec-core', 'EC 员工中心', 'SERVICE', 'http_push'], ['agent-aira', 'Aira HR Agent', 'AGENT', 'mcp'],
    ] as const) {
      const apiKey = newKey('hrmc_src_')
      const rows = await db.insert(sources).values({ code, name, sourceKind, pluginType,
        apiKeyHash: hashKey(apiKey), apiKeyPrefix: apiKey.slice(0, 16) }).onConflictDoNothing().returning()
      if (rows.length) issued.push({ code, kind: 'source', key: apiKey })
    }
    const { ec, followup } = onboardingCatalog(new Date().toISOString())
    for (const def of [ec, followup]) {
      const [source] = await db.select().from(sources).where(eq(sources.code, def.sourceCode))
      await db.insert(defs).values({ sourceId: source.id, eventType: def.eventType, name: def.name,
        category: def.category, description: def.description, activeSchemaVersion: def.activeSchemaVersion }).onConflictDoNothing()
      const [row] = await db.select().from(defs).where(eq(defs.eventType, def.eventType))
      for (const { version, jsonSchema, samplePayload, changelog } of def.versions) {
        await db.insert(versions).values({ eventId: row.id, version, jsonSchema, samplePayload, changelog }).onConflictDoNothing()
      }
    }
    for (const [code, name, consumerType] of [
      ['agent-aira', 'Aira HR Agent', 'AGENT'], ['agent-it', 'IT 资产 Agent', 'AGENT'],
      ['agent-care', '关怀督办 Agent', 'AGENT'], ['sys-payroll', '薪酬系统', 'SERVICE'],
    ] as const) {
      const mcpKey = consumerType === 'AGENT' ? newKey('hrmc_mcp_') : undefined
      const mcpScopes: Consumer['mcpScopes'] = code === 'agent-aira' ? [...scopes] : mcpKey ? ['catalog:read'] : []
      const signing = newKey('sig_')
      const rows = await db.insert(consumers).values({ code, name, consumerType, mcpScopes,
        mcpApiKeyHash: mcpKey && hashKey(mcpKey), mcpApiKeyPrefix: mcpKey?.slice(0, 16),
        signingSecretEncrypted: encrypt(signing, key) }).onConflictDoNothing().returning()
      if (rows.length) {
        issued.push({ code, kind: 'signing', key: signing })
        if (mcpKey) issued.push({ code, kind: 'mcp', key: mcpKey })
      }
    }
    for (const [code, eventType, name, filterExpr] of [
      ['agent-aira', ec.eventType, '入职里程碑分析', ''], ['agent-it', ec.eventType, '首日设备准备', "data.milestone == 'DAY_1'"],
      ['agent-care', followup.eventType, '试用期面谈跟进', ''],
    ]) {
      const [consumer] = await db.select().from(consumers).where(eq(consumers.code, code))
      const [def] = await db.select().from(defs).where(eq(defs.eventType, eventType))
      const already = await db.select().from(subs).where(and(eq(subs.consumerId, consumer.id), eq(subs.eventId, def.id)))
      if (!already.length) await db.insert(subs).values({ consumerId: consumer.id, eventId: def.id,
        name, filterExpr, sinkConfigPublic: { url: 'https://' + code + '.example.test/events', method: 'POST' } })
    }
    return issued
  })
}

if (import.meta.filename === process.argv[1] && import.meta.filename.endsWith('/seed.ts')) {
  const config = loadConfig()
  const pool = new pg.Pool({ connectionString: config.DATABASE_URL })
  try {
    await runMigrations(pool)
    for (const entry of await runSeed(pool, config.ENCRYPTION_KEY)) console.log(entry.code, entry.kind, entry.key)
  } finally { await pool.end() }
}
