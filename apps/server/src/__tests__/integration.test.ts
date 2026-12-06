import { createHmac, randomBytes } from 'node:crypto'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { activeVersion, type RuntimeState, type EventInstance, type Delivery, type PublishResult } from '@hrmc/shared'
import { buildApp } from '../app'
import { loadConfig, type Config } from '../config'
import { runMigrations } from '../db/migrate'
import { runSeed } from '../db/seed'
import { hashKey } from '../core/crypto'
import { purgeExpiredEvents } from '../core/retentionWorker'
import { transaction } from '../db/client'

const ec = 'hr.onboarding.milestone.reached'
const followup = 'hr.probation.followup.created'
const admin = 'integration-admin'
const bearer = (key: string) => ({ authorization: 'Bearer ' + key })
type Receipt = { headers: IncomingHttpHeaders; body: string; path: string }
type Method = 'GET' | 'POST' | 'DELETE' | 'PATCH'

describe('PostgreSQL, pg-boss, Webhook and MCP', () => {
  let pool: pg.Pool, owner: pg.Pool, schema: string, app: Awaited<ReturnType<typeof buildApp>>
  let receiver: Server, endpoint: string, origin: string, config: Config
  let issued: Awaited<ReturnType<typeof runSeed>>, state: RuntimeState
  let receipts: Receipt[], replies: Map<string, number[]>, clients: Client[]
  let retryAcknowledgment: Promise<void> | undefined
  const seedKey = (code: string, kind: string) => issued.find(k => k.code === code && k.kind === kind)!.key
  function api(method: Method, path: string, body?: object, token = admin, headers = {}) {
    return app.inject({ method, url: '/api/v1' + path, payload: body, headers: { ...(token ? bearer(token) : {}), ...headers } })
  }
  async function ok(method: Method, path: string, body?: object) {
    const res = await api(method, path, body)
    expect(res.statusCode, method + ' ' + path + ' ' + (res.statusCode >= 400 ? res.body : '')).toBeLessThan(300)
    return res.json()
  }
  async function error(method: Method, path: string, body: object | undefined, status: number, code: string, token = admin) {
    const res = await api(method, path, body, token)
    expect(res.statusCode).toBe(status)
    expect(res.json().error).toMatchObject({ code, requestId: expect.stringMatching(/^req_/) })
  }
  const sample = (type = ec) => activeVersion(state.definitions.find(d => d.eventType === type)!).samplePayload
  function push(body: object, headers = {}) { return api('POST', '/events/publish', body, seedKey('ec-core', 'source'), headers) }
  async function send(subject: string, data = sample()) {
    const res = await push({ eventType: ec, subject, data })
    expect(res.statusCode, res.body).toBe(202)
    return res.json<PublishResult>()
  }
  const deliveryRows = async (eventId: string): Promise<Delivery[]> => ok('GET', '/deliveries?eventId=' + eventId)
  async function waitForDelivery(eventId: string, consumerCode: string, status: Delivery['deliveryStatus']) {
    return vi.waitFor(async () => {
      const d = (await deliveryRows(eventId)).find(d => d.consumerCode === consumerCode)
      expect(d?.deliveryStatus).toBe(status)
      return d!
    }, { timeout: 20000, interval: 40 })
  }
  async function connect(key: string) {
    const c = new Client({ name: 'hrmc-test', version: '1' })
    clients.push(c)
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), { requestInit: { headers: bearer(key) } }))
    return c
  }
  beforeEach(async () => {
    const url = process.env.TEST_DATABASE_URL
    if (!url || new URL(url).pathname !== '/hr_event_center_test') throw new Error('TEST_DATABASE_URL must select hr_event_center_test')
    clients = []
    retryAcknowledgment = undefined
    receipts = []
    replies = new Map()
    schema = 'hrmc_t_' + randomBytes(6).toString('hex')
    owner = new pg.Pool({ connectionString: url })
    await owner.query('CREATE SCHEMA ' + schema)
    // Every case owns its tables and queue; an existing test database can stay populated.
    const isolated = new URL(url)
    isolated.searchParams.set('options', '-c search_path=' + schema)
    pool = new pg.Pool({ connectionString: isolated.href })
    expect((await pool.query('SELECT current_schema() AS name')).rows[0].name).toBe(schema)
    config = loadConfig({ ...process.env, DATABASE_URL: url, ENCRYPTION_KEY: '12'.repeat(32), ADMIN_TOKEN: admin,
      WEBHOOK_ALLOW_PRIVATE_URLS: 'true', SERVE_STATIC: 'false', RETENTION_CLEANUP_INTERVAL_MS: '0' })
    await runMigrations(pool)
    issued = await runSeed(pool, config.ENCRYPTION_KEY)
    receiver = createServer(async (req, res) => {
      const chunks = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const body = Buffer.concat(chunks).toString()
      receipts.push({ path: req.url!, headers: req.headers, body })
      const subject = String(JSON.parse(body).subject)
      const statuses = replies.get(subject)
      if (subject === 'transient' && req.headers['x-hrmc-attempt'] === '2') await retryAcknowledgment
      res.statusCode = statuses?.shift() ?? 202
      res.end(res.statusCode === 400 ? 'x'.repeat(5000) : 'received')
    })
    receiver.listen(0, '127.0.0.1')
    await once(receiver, 'listening')
    endpoint = 'http://127.0.0.1:' + (receiver.address() as AddressInfo).port
    app = await buildApp({ config, pool, queueSchema: schema + '_q' })
    origin = await app.listen({ port: 0, host: '127.0.0.1' })
    state = (await ok('GET', '/bootstrap')).state
    for (const sub of state.subscriptions) {
      await ok('PATCH', '/subscriptions/' + sub.id, {
        sinkConfig: { url: endpoint + '/' + sub.consumerCode, headers: { Authorization: 'Bearer receiver' } },
        retryPolicy: { maxAttempts: 2, initialDelaySec: 1, backoffMultiplier: 2, timeoutMs: 3000 },
      })
    }
  })
  afterEach(async () => {
    for (const c of clients ?? []) await c.close()
    if (app) await app.close()
    if (receiver?.listening) await new Promise<void>((resolve, reject) => receiver.close(e => e ? reject(e) : resolve()))
    if (pool && !pool.ended) await pool.end()
    if (owner && !owner.ended) {
      try {
        await owner.query('DROP SCHEMA IF EXISTS ' + schema + '_q CASCADE')
        await owner.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE')
      } finally { await owner.end() }
    }
  })

  it('installs nine business tables, tracks migrations and seeds only missing configuration and keys', async () => {
    await runMigrations(pool)
    expect(await runSeed(pool, config.ENCRYPTION_KEY)).toEqual([])
    expect((await pool.query('SELECT name FROM _schema_migrations ORDER BY name')).rows).toEqual([
      { name: '0001_init.sql' }, { name: '0002_event_retention.sql' },
    ])
    expect((await pool.query('SELECT tablename FROM pg_tables WHERE schemaname = $1', [schema])).rows).toHaveLength(10)
    expect(state.sources.map(s => s.code).sort()).toEqual(['agent-aira', 'ec-core'])
    expect(state.definitions.map(d => [d.eventType, d.activeSchemaVersion]).sort()).toEqual([[ec, 'v2'], [followup, 'v1']])
    expect(state.consumers).toHaveLength(4)
    expect(state.subscriptions).toHaveLength(3)
    expect((await ok('GET', '/bootstrap')).meta).toEqual({ mode: 'http', supportedSourcePlugins: ['http_push', 'mcp'], adminAuthRequired: true })
    const health = await app.inject({ url: '/health', headers: { origin } })
    expect(health.statusCode).toBe(200)
    expect(health.json()).toEqual({ status: 'ok', db: 'up', mode: 'http', adminAuthRequired: true })
    expect(health.headers['access-control-allow-origin']).toBe(origin)
    await error('GET', '/bootstrap', undefined, 401, 'UNAUTHORIZED', '')
    config.ADMIN_TOKEN = ''
    expect((await api('GET', '/bootstrap', undefined, '')).statusCode).toBe(200)
    expect((await api('POST', '/events/publish', {}, '')).statusCode).toBe(401)
  })

  it('manages configuration, rotates credentials, preserves masked secrets and validates transitions', async () => {
    expect((await ok('GET', '/plugins/sources')).map((p: { type: string }) => p.type)).toEqual(['http_push', 'mcp'])
    expect((await ok('GET', '/plugins/sinks'))[0].type).toBe('webhook')
    const fields = { code: 'hr-extra', name: 'HR', sourceKind: 'SERVICE', pluginType: 'http_push' }
    await error('POST', '/sources', { ...fields, pluginType: 'feishu_ws' }, 400, 'PLUGIN_NOT_SUPPORTED')
    const source = await ok('POST', '/sources', { ...fields, config: { password: 'original' } })
    await error('POST', '/sources', fields, 409, 'INVALID_CODE')
    const sourcePath = '/sources/' + source.id
    expect(source.apiKey).toMatch(/^hrmc_src_/)
    const ciphertext = async () => (await pool.query('SELECT config_encrypted AS enc FROM event_sources WHERE id=$1', [source.id])).rows[0].enc
    const initial = await ciphertext()
    expect(initial).toBeTruthy()
    expect(initial).not.toContain('original')
    expect((await ok('PATCH', sourcePath, { config: { password: '••••••••' } })).config.password).toBe('••••••••')
    await ok('PATCH', sourcePath, { name: '人事系统' })
    expect(await ciphertext()).toBe(initial)
    const rotated = (await ok('POST', sourcePath + '/rotate-key')).apiKey
    expect(rotated).not.toBe(source.apiKey)
    await error('POST', '/events/publish', {}, 401, 'UNAUTHORIZED', source.apiKey)
    await ok('POST', sourcePath + '/toggle')
    await error('POST', '/events/publish', {}, 400, 'SOURCE_DISABLED', rotated)
    await ok('POST', sourcePath + '/toggle')
    await ok('DELETE', sourcePath)
    await error('DELETE', '/sources/' + state.sources.find(s => s.code === 'ec-core')!.id, undefined, 409, 'SOURCE_IN_USE')
    const def = await ok('POST', '/events', { eventType: 'hr.test.created', sourceCode: 'ec-core', name: '测试', category: 'HR' })
    expect(def.versions).toHaveLength(1)
    expect(def.retentionDays).toBe(7)
    const schema = { type: 'object', required: ['score'], properties: { score: { type: 'number' } } }
    await error('POST', '/events/' + def.id + '/schemas', { jsonSchema: schema, samplePayload: {} }, 400, 'INVALID_SAMPLE')
    expect(await ok('POST', '/events/' + def.id + '/schemas', { jsonSchema: schema, samplePayload: { score: 2 } })).toMatchObject({ version: 'v2' })
    expect((await ok('GET', '/events/' + def.id)).activeSchemaVersion).toBe('v2')
    const consumer = await ok('POST', '/consumers', { code: 'new-agent', name: 'New', consumerType: 'AGENT', mcpScopes: ['catalog:read'] })
    expect(consumer.mcpApiKey).toMatch(/^hrmc_mcp_/)
    expect((await ok('POST', '/consumers/' + consumer.id + '/rotate-secret', { kind: 'signing' })).secret).not.toBe(consumer.signingSecret)
    await ok('PATCH', '/consumers/' + consumer.id, { consumerType: 'SERVICE' })
    await error('POST', '/consumers/' + consumer.id + '/rotate-secret', { kind: 'mcp' }, 400, 'INVALID_CONSUMER')
    const sub = await ok('POST', '/subscriptions', { name: '新订阅', eventType: def.eventType, consumerCode: consumer.code,
      sinkConfig: { url: endpoint, headers: { Authorization: 'Bearer first' } }, status: 'PENDING_APPROVAL', filterExpr: 'data.score > 1' })
    const path = '/subscriptions/' + sub.id
    expect(sub.sinkConfig.headers.Authorization).toBe('••••••••')
    const enc = async () => (await pool.query('SELECT sink_config_encrypted AS enc FROM event_subscriptions WHERE id=$1', [sub.id])).rows[0].enc
    const before = await enc()
    await ok('PATCH', path, { sinkConfig: { headers: { Authorization: '••••••••' } } })
    await ok('PATCH', path, { sinkConfig: { method: 'PUT' } })
    expect(await enc()).toBe(before)
    await ok('POST', path + '/approve')
    await ok('POST', path + '/pause')
    await error('POST', path + '/pause', undefined, 409, 'INVALID_STATE')
    await ok('POST', path + '/resume')
    expect(await ok('POST', '/subscriptions/preview-filter', { filterExpr: sub.filterExpr, data: { score: 0 } })).toEqual({ matched: false })
    const playground = '/events/' + def.id + '/playground'
    expect((await ok('POST', playground, { data: { score: 2 } })).routes[0].matched).toBe(true)
    expect(await ok('GET', '/instances')).toHaveLength(0)
    const { publishResult } = await ok('POST', playground, { data: { score: 2 }, send: true })
    await waitForDelivery(publishResult.eventId, consumer.code, 'DELIVERED')
    expect(receipts[0].headers.authorization).toBe('Bearer first')
    const snapshot = JSON.stringify(await ok('GET', '/bootstrap'))
    for (const secret of [source.apiKey, consumer.signingSecret, 'Bearer receiver', 'Bearer first']) expect(snapshot).not.toContain(secret)
  })

  it('validates new event names and preserves immutable names on updates, including legacy definitions', async () => {
    const fields = { sourceCode: 'ec-core', name: '测试', category: 'HR' }
    const legacy = 'hr.created'
    for (const eventType of [legacy, 'a.b.c.d.e', 'hr.payRoll.created', 'hr.pay-roll.created', 'hr.' + 'a'.repeat(118) + '.created']) {
      await error('POST', '/events', { ...fields, eventType }, 400, 'INVALID_ARGUMENT')
    }
    const eventType = 'hr.payroll.batch.created'
    const def = await ok('POST', '/events', { ...fields, eventType })
    expect(def.eventType).toBe(eventType)
    const path = '/events/' + def.id
    await error('PATCH', path, { eventType: 'hr.employee.created' }, 409, 'INVALID_CODE')
    await error('PATCH', path, { eventType: legacy }, 409, 'INVALID_CODE')

    await pool.query('UPDATE event_definitions SET event_type = $1 WHERE id = $2', [legacy, def.id])
    expect(await ok('PATCH', path, { description: '历史定义' })).toMatchObject({ eventType: legacy, description: '历史定义' })
    expect(await ok('PATCH', path, { eventType: legacy, status: 'DEPRECATED' })).toMatchObject({ eventType: legacy, status: 'DEPRECATED' })
    await error('PATCH', path, { eventType }, 409, 'INVALID_CODE')
  })

  it('validates retention on create and update and preserves it on unrelated edits', async () => {
    const input = { eventType: 'hr.retention.tested', sourceCode: 'ec-core', name: '测试', category: 'HR' }
    for (const retentionDays of [0, -1, 1.5, 36501])
      await error('POST', '/events', { ...input, retentionDays }, 400, 'VALIDATION_ERROR')
    const def = await ok('POST', '/events', { ...input, retentionDays: 30 })
    expect(def.retentionDays).toBe(30)
    const path = '/events/' + def.id
    expect((await ok('PATCH', path, { name: '历史事件' })).retentionDays).toBe(30)
    for (const retentionDays of [0, -1, 1.5, 36501])
      await error('PATCH', path, { retentionDays }, 400, 'VALIDATION_ERROR')
    expect((await ok('GET', path)).retentionDays).toBe(30)
    expect((await ok('PATCH', path, { retentionDays: 1 })).retentionDays).toBe(1)
  })

  it('purges expired events and deliveries after retention is shortened and preserves newer lineage', async () => {
    const root = await send('retention')
    const delivery = await waitForDelivery(root.eventId, 'agent-aira', 'DELIVERED')
    expect(delivery.attempts).toHaveLength(1)
    const followupDef = state.definitions.find(d => d.eventType === followup)!
    const { publishResult: child } = await ok('POST', '/events/' + followupDef.id + '/playground',
      { parentId: root.eventId, data: sample(followup), send: true })
    const [replay] = await ok('POST', '/events/replay', { eventIds: [root.eventId] })
    const links = async () => (await pool.query(
      'SELECT parent_id, replayed_from_event_id FROM event_instances WHERE id IN ($1, $2) ORDER BY is_replay',
      [child.eventId, replay.eventId])).rows
    expect(await links()).toEqual([{ parent_id: root.eventId, replayed_from_event_id: null },
      { parent_id: null, replayed_from_event_id: root.eventId }])

    await pool.query("UPDATE event_instances SET received_at = now() - interval '3 days' WHERE id = $1", [root.eventId])
    const def = state.definitions.find(d => d.eventType === ec)!
    expect(def.retentionDays).toBe(7)
    expect(await purgeExpiredEvents(pool)).toBe(0)
    expect(await deliveryRows(root.eventId)).toHaveLength(2)
    await ok('PATCH', '/events/' + def.id, { retentionDays: 1 })
    // Polling is disabled. The committed PATCH must trigger this cleanup itself.
    await vi.waitFor(async () => {
      expect((await pool.query('SELECT id FROM event_instances WHERE id = $1', [root.eventId])).rowCount).toBe(0)
    }, { timeout: 5000 })
    expect(await deliveryRows(root.eventId)).toEqual([])
    expect((await pool.query('SELECT id FROM event_delivery_attempts WHERE delivery_id = $1', [delivery.id])).rowCount).toBe(0)
    expect(await links()).toEqual([{ parent_id: null, replayed_from_event_id: null },
      { parent_id: null, replayed_from_event_id: null }])

    const later = { now: new Date(Date.now() + 8 * 86_400_000), batchSize: 1 }
    await transaction(pool, async client => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('hrmc-retention-cleanup'))")
      expect(await purgeExpiredEvents(pool, later)).toBe(0)
    })
    expect(await purgeExpiredEvents(pool, later)).toBe(2)
    expect(await purgeExpiredEvents(pool, later)).toBe(0)
  })

  it('publishes with header precedence, races idempotency, validates STRICT/WARN and handles partial batches and lineage errors', async () => {
    const payload = { eventType: ec, data: sample(), idempotencyKey: 'body-key', traceId: 'body-trace' }
    await error('POST', '/events/publish', payload, 401, 'UNAUTHORIZED')
    await error('POST', '/events/publish', payload, 403, 'FORBIDDEN', seedKey('agent-aira', 'source'))
    await error('POST', '/events/publish', { eventType: followup, data: sample(followup) }, 403, 'FORBIDDEN', seedKey('ec-core', 'source'))
    const responses = await Promise.all(Array.from({ length: 6 }, () => push(payload, { 'idempotency-key': 'same', 'x-trace-id': 'header-trace' })))
    expect(responses.map(r => r.statusCode).sort()).toEqual([200, 200, 200, 200, 200, 202])
    const first = responses.find(r => r.statusCode === 202)!.json()
    expect(first).toMatchObject({ deduplicated: false, hopCount: 0, traceId: 'header-trace', matchedSubscriptions: 1 })
    expect(responses.filter(r => r.statusCode === 200).every(r => r.json().deduplicated && r.json().eventId === first.eventId)).toBe(true)
    const [stored] = await ok('GET', '/instances?traceId=header-trace')
    expect(stored.idempotencyKey).toBe('same')
    const loop = await push({ eventType: ec, data: sample() }, { 'x-parent-id': first.eventId })
    expect(loop.statusCode).toBe(409)
    expect(loop.json().error.code).toBe('LOOP_DETECTED')
    expect((await push({ eventType: ec, data: {}, parentId: 'evt_missing' })).json().error.code).toBe('PARENT_NOT_FOUND')
    const invalid = await push({ eventType: ec, data: {} })
    expect(invalid.statusCode).toBe(400)
    expect(invalid.json().error.code).toBe('SCHEMA_VALIDATION_FAILED')
    const token = seedKey('ec-core', 'source')
    await error('POST', '/events/publish:batch', { events: [] }, 401, 'UNAUTHORIZED', '')
    await error('POST', '/events/publish:batch', { events: Array(101).fill(payload) }, 400, 'BATCH_TOO_LARGE', token)
    const batch = await api('POST', '/events/publish:batch', { events: [payload, { eventType: ec, data: {} }] }, token)
    expect(batch.statusCode).toBe(202)
    expect(batch.json()).toMatchObject([{ ok: true }, { ok: false, error: { code: 'SCHEMA_VALIDATION_FAILED' } }])
    await ok('PATCH', '/events/' + state.definitions.find(d => d.eventType === ec)!.id, { validationMode: 'WARN' })
    const warned = await send('warned', {})
    expect(warned.validationStatus).toBe('WARNED')
    const trace = await ok('GET', '/instances/' + warned.eventId + '/trace')
    expect(trace.instances[0].validationErrors.length).toBeGreaterThan(0)
  })

  it('signs exact CloudEvents bytes, records attempts, retries transient errors, handles DLQ and replays', async () => {
    const result = await send('accepted')
    const d = await waitForDelivery(result.eventId, 'agent-aira', 'DELIVERED')
    const filtered = await waitForDelivery(result.eventId, 'agent-it', 'FILTERED_OUT')
    expect(filtered.attempts).toEqual([])
    expect(d.attempts).toMatchObject([{ attemptNo: 1, httpStatus: 202 }])
    const { headers, body } = receipts.find(r => r.headers['x-hrmc-delivery-id'] === d.id)!
    const expected = createHmac('sha256', seedKey('agent-aira', 'signing')).update(headers['x-hrmc-timestamp'] + '.' + body).digest('hex')
    expect(headers).toMatchObject({ 'content-type': 'application/cloudevents+json', 'x-hrmc-event-id': result.eventId,
      'x-hrmc-event-type': ec, 'x-hrmc-attempt': '1', 'x-hrmc-signature': 'v1=' + expected })
    const envelope = JSON.parse(body)
    expect(envelope).toEqual(d.deliveredPayloadSnapshot)
    expect(envelope).toMatchObject({ specversion: '1.0', traceid: result.traceId, source: 'ec-core', type: ec, subject: 'accepted', data: sample() })
    expect('parentid' in envelope).toBe(false)
    const emptySubject = await send('')
    const emptyDelivery = await waitForDelivery(emptySubject.eventId, 'agent-aira', 'DELIVERED')
    expect('subject' in emptyDelivery.deliveredPayloadSnapshot!).toBe(false)
    expect('parentid' in emptyDelivery.deliveredPayloadSnapshot!).toBe(false)
    replies.set('permanent', [400])
    const dead = await waitForDelivery((await send('permanent')).eventId, 'agent-aira', 'DLQ')
    expect(dead.attempts).toMatchObject([{ attemptNo: 1, httpStatus: 400, responseBody: 'x'.repeat(4096) }])
    replies.set('transient', [503, 202])
    let acknowledge!: () => void
    retryAcknowledgment = new Promise(resolve => { acknowledge = resolve })
    const transient = await send('transient')
    try {
      expect((await waitForDelivery(transient.eventId, 'agent-aira', 'RETRYING')).attempts).toMatchObject([{ httpStatus: 503 }])
    } finally {
      acknowledge()
    }
    expect((await waitForDelivery(transient.eventId, 'agent-aira', 'DELIVERED')).attempts).toMatchObject([{ attemptNo: 1, httpStatus: 503 }, { attemptNo: 2, httpStatus: 202 }])
    replies.set('exhausted', [503, 503])
    const exhausted = await waitForDelivery((await send('exhausted')).eventId, 'agent-aira', 'DLQ')
    expect(exhausted.attempts).toHaveLength(2)
    await ok('POST', '/deliveries/' + exhausted.id + '/retry')
    const retried = await waitForDelivery(exhausted.eventId, 'agent-aira', 'DELIVERED')
    expect(retried.attempts[2]).toMatchObject({ attemptNo: 3, httpStatus: 202 })
    await error('POST', '/deliveries/' + exhausted.id + '/retry', undefined, 409, 'INVALID_STATE')
    const [all] = await ok('POST', '/events/replay', { eventIds: [result.eventId] })
    await waitForDelivery(all.eventId, 'agent-aira', 'DELIVERED')
    expect(await deliveryRows(all.eventId)).toHaveLength(2)
    const [targeted] = await ok('POST', '/events/replay', { eventIds: [result.eventId], subscriptionId: d.subscriptionId })
    await waitForDelivery(targeted.eventId, 'agent-aira', 'DELIVERED')
    expect(await deliveryRows(targeted.eventId)).toHaveLength(1)
    const replayed: EventInstance[] = await ok('GET', '/instances?subject=accepted')
    expect(replayed.filter(e => e.isReplay).map(e => e.replayedFromEventId)).toEqual([result.eventId, result.eventId])
  })

  it('serves stateless MCP discovery, tools and resources with scoped identity, lineage, webhook fanout and audits', async () => {
    const raw = (key: string) => fetch(origin + '/mcp', { method: 'POST', headers: {
      ...bearer(key), 'content-type': 'application/json', accept: 'application/json, text/event-stream',
    }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })
    expect((await raw('invalid')).status).toBe(401)
    await pool.query("UPDATE event_consumers SET mcp_api_key_hash=$1 WHERE code='sys-payroll'", [hashKey('service-key')])
    expect((await raw('service-key')).status).toBe(403)
    const itAgent = await connect(seedKey('agent-it', 'mcp'))
    const args = { eventType: followup, data: sample(followup) }
    async function tool(c: Client, name: string, args: object) {
      const result = await c.callTool({ name, arguments: { ...args } })
      const [content] = result.content as { text: string }[]
      return { failed: result.isError === true, value: JSON.parse(content.text) }
    }
    expect(await tool(itAgent, 'publish_event', args)).toMatchObject({ failed: true, value: { error: { code: 'FORBIDDEN' } } })
    const c = await connect(seedKey('agent-aira', 'mcp'))
    expect((await c.listTools()).tools.map(t => t.name).sort()).toEqual(['get_event_schema', 'list_event_catalog', 'publish_event'])
    expect((await c.listResources()).resources[0].uri).toBe('hrmc://catalog/events')
    expect((await c.listResourceTemplates()).resourceTemplates[0].uriTemplate).toBe('hrmc://catalog/events/{eventType}')
    const catalog = await tool(c, 'list_event_catalog', { category: '入职管理' })
    expect(catalog.value).toMatchObject([{ eventType: ec }])
    const schema = await tool(c, 'get_event_schema', { eventType: ec, version: 'v1' })
    expect(schema.value.version).toBe('v1')
    const resource = async (uri: string) => {
      const [content] = (await c.readResource({ uri })).contents
      if (!('text' in content)) throw new Error('Expected a JSON text resource')
      return JSON.parse(content.text)
    }
    expect(await resource('hrmc://catalog/events')).toHaveLength(2)
    expect(await resource('hrmc://catalog/events/' + followup)).toMatchObject({ eventType: followup, samplePayload: sample(followup) })
    expect(await tool(c, 'get_event_schema', {})).toMatchObject({ failed: true, value: { error: { code: 'INVALID_ARGUMENT' } } })
    expect(await tool(c, 'publish_event', { eventType: ec, data: sample() })).toMatchObject({ failed: true, value: { error: { code: 'FORBIDDEN' } } })
    const parent = await send('upstream')
    const child = await tool(c, 'publish_event', { ...args, parentId: parent.eventId })
    expect(child.value).toMatchObject({ traceId: parent.traceId, hopCount: 1, matchedSubscriptions: 1 })
    await waitForDelivery(child.value.eventId, 'agent-care', 'DELIVERED')
    expect(receipts.find(r => r.path === '/agent-care')?.body).toContain(parent.eventId)
    const trace = await ok('GET', '/instances/' + child.value.eventId + '/trace')
    expect(trace.instances).toHaveLength(2)
    expect(await ok('POST', '/mcp/simulate/tool', { actor: 'agent-aira', tool: 'get_event_schema', args: { eventType: ec, version: 'v1' } })).toEqual(schema.value)
    expect(await ok('POST', '/mcp/simulate/resource', { actor: 'agent-aira', uri: 'hrmc://catalog/events' })).toEqual(await resource('hrmc://catalog/events'))
    await ok('PATCH', '/consumers/' + state.consumers.find(c => c.code === 'agent-aira')!.id, { mcpScopes: ['event:publish'] })
    await expect(c.readResource({ uri: 'hrmc://catalog/events' })).rejects.toThrow(/FORBIDDEN/)
    await error('POST', '/mcp/simulate/resource', { actor: 'agent-aira', uri: 'hrmc://catalog/events' }, 403, 'FORBIDDEN')
    await ok('PATCH', '/consumers/' + state.consumers.find(c => c.code === 'agent-aira')!.id, { status: 'SUSPENDED' })
    expect((await raw(seedKey('agent-aira', 'mcp'))).status).toBe(403)
    const audit = await ok('GET', '/audit-logs')
    for (const [actor, action, result] of [['agent-aira', 'read_resource', 'FORBIDDEN'], ['agent-aira', 'get_event_schema', 'INVALID_ARGUMENT'],
      ['agent-aira', 'read_resource', 'OK'], ['agent-aira', 'publish_event', 'OK'], ['agent-it', 'publish_event', 'FORBIDDEN']]) {
      expect(audit).toContainEqual(expect.objectContaining({ actor, action, result }))
    }
  })
})
