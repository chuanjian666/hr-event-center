import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual, promisify } from 'node:util'
import pg from 'pg'
import { activeVersion, onboardingCatalog } from '@hrmc/shared'
import type { Consumer, EventDefinition, EventSource, Subscription } from '@hrmc/shared'
import { buildApp } from '../../apps/server/src/app'
import { loadConfig, repoRoot } from '../../apps/server/src/config'
import { runSeed } from '../../apps/server/src/db/seed'

export type OnClose = (close: () => Promise<unknown>) => void

export async function startEmbedded(port: number, ui: boolean, signal: AbortSignal, onClose: OnClose) {
  if (!process.env.DATABASE_URL) {
    throw new Error('缺少 DATABASE_URL。请参考 .env.example，在仓库根目录 .env 中填写 PostgreSQL 连接地址。')
  }
  const adminToken = ui ? '' : randomBytes(32).toString('hex')
  const config = loadConfig({ ...process.env, PORT: String(port), ADMIN_TOKEN: adminToken,
    WEBHOOK_ALLOW_PRIVATE_URLS: 'true', SERVE_STATIC: ui ? 'true' : 'false' })
  const schema = 'hrmc_ex_' + randomBytes(4).toString('hex')
  if (!/^hrmc_ex_[a-f0-9]{8}$/.test(schema)) throw new Error('临时 Schema 名无效')
  const queueSchema = schema + '_q'
  const owner = new pg.Pool({ connectionString: config.DATABASE_URL, connectionTimeoutMillis: 5000 })
  onClose(() => owner.end())
  try {
    // One implicit transaction reserves both names. A collision grants no ownership.
    await owner.query('CREATE SCHEMA ' + schema + '; CREATE SCHEMA ' + queueSchema)
  } catch (error) {
    throw new Error('无法连接 PostgreSQL 或创建临时 Schema。请检查数据库服务、.env 中 DATABASE_URL 的地址、端口、密码及 CREATE 权限。' +
      ' (' + (error instanceof Error ? error.message : String(error)) + ')')
  }
  onClose(() => owner.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'))
  onClose(() => owner.query('DROP SCHEMA IF EXISTS ' + queueSchema + ' CASCADE'))
  signal.throwIfAborted()
  const isolated = new URL(config.DATABASE_URL)
  isolated.searchParams.set('options', '-c search_path=' + schema)
  const pool = new pg.Pool({ connectionString: isolated.href, connectionTimeoutMillis: 5000 })
  onClose(() => pool.end())
  const current = await pool.query<{ name: string }>('SELECT current_schema() AS name')
  if (current.rows[0]?.name !== schema) throw new Error('业务连接未进入本次临时 Schema')

  if (ui) {
    console.log('正在构建连接本次 Event Center 的 Web 管理台…')
    await promisify(execFile)('npm', ['run', 'build', '-w', '@hrmc/web'], {
      cwd: fileURLToPath(repoRoot), env: { ...process.env, VITE_API_MODE: 'http' }, signal,
    })
  }
  const app = await buildApp({ config, pool, queueSchema })
  onClose(() => app.close())
  const issued = await runSeed(pool, config.ENCRYPTION_KEY)
  signal.throwIfAborted()
  const origin = await app.listen({ port, host: '127.0.0.1' })
  return { origin, adminToken, issued }
}

export function controlPlane(origin: string, token: string, signal: AbortSignal) {
  return async function request<T>(path: string, method = 'GET', body?: object): Promise<T> {
    const response = await fetch(new URL('/api/v1' + path, origin), {
      method, signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      headers: { ...(token && { authorization: 'Bearer ' + token }), ...(body && { 'content-type': 'application/json' }) },
      body: body && JSON.stringify(body),
    })
    if (!response.ok) throw new Error(method + ' ' + path + ' · HTTP ' + response.status + ' ' + await response.text())
    return await response.json() as T
  }
}
type Request = ReturnType<typeof controlPlane>
type Issued = Awaited<ReturnType<typeof runSeed>>

export function scenario(external: boolean) {
  const { ec, followup } = onboardingCatalog(new Date().toISOString())
  const prefix = external ? 'ex-' : ''
  return {
    ecCode: prefix + ec.sourceCode,
    rootType: external ? 'demo.onboarding.milestone.reached' : ec.eventType,
    followupType: external ? 'demo.probation.followup.created' : followup.eventType,
    aira: prefix + 'agent-aira', it: prefix + 'agent-it', care: prefix + 'agent-care', mentor: prefix + 'agent-mentor',
    ec, followup,
  }
}
export type Scenario = ReturnType<typeof scenario>

async function ensureDefinition(request: Request, existing: EventDefinition | undefined, template: EventDefinition,
  eventType: string, sourceCode: string) {
  const fields = { eventType, sourceCode, name: template.name, description: template.description,
    category: template.category, validationMode: template.validationMode, status: template.status }
  let def = existing
  if (!def) {
    def = await request<EventDefinition>('/events', 'POST', { ...fields, ...template.versions[0] })
  } else if (def.status !== fields.status || def.sourceCode !== sourceCode ||
    def.validationMode !== fields.validationMode || def.category !== fields.category) {
    def = await request<EventDefinition>('/events/' + def.id, 'PATCH', fields)
  }
  const latest = activeVersion(template)
  if (!isDeepStrictEqual(activeVersion(def).jsonSchema, latest.jsonSchema)) {
    await request('/events/' + def.id + '/schemas', 'POST', {
      jsonSchema: latest.jsonSchema, samplePayload: latest.samplePayload, changelog: latest.changelog,
    })
  }
}

export async function provision(request: Request, s: Scenario, issued?: Issued) {
  const sources = await request<EventSource[]>('/sources')
  let apiKey = ''
  for (const [code, name, sourceKind, pluginType] of [
    [s.ecCode, 'EC 员工中心', 'SERVICE', 'http_push'], [s.aira, 'Aira HR Agent', 'AGENT', 'mcp'],
  ] as const) {
    const fields = { code, name, sourceKind, pluginType, status: 'ENABLED' }
    const old = sources.find(row => row.code === code)
    let key = issued?.find(row => row.kind === 'source' && row.code === code)?.key
    if (!old) {
      key = (await request<{ apiKey: string }>('/sources', 'POST', fields)).apiKey
    } else {
      if (old.pluginType !== pluginType || old.sourceKind !== sourceKind || old.status !== fields.status) {
        await request('/sources/' + old.id, 'PATCH', fields)
      }
      key ??= (await request<{ apiKey: string }>('/sources/' + old.id + '/rotate-key', 'POST')).apiKey
    }
    if (code === s.ecCode) apiKey = key
  }
  if (!issued) {
    const defs = await request<EventDefinition[]>('/events')
    for (const [template, eventType, source] of [[s.ec, s.rootType, s.ecCode], [s.followup, s.followupType, s.aira]] as const) {
      await ensureDefinition(request, defs.find(d => d.eventType === eventType), template, eventType, source)
    }
  }

  const consumers = await request<Consumer[]>('/consumers')
  const signing = new Map<string, string>()
  let airaMcpKey = ''
  for (const [code, name] of [[s.aira, 'Aira HR Agent'], [s.it, 'IT 资产 Agent'], [s.care, '关怀督办 Agent'], [s.mentor, '导师分配 Agent']]) {
    const old = consumers.find(c => c.code === code)
    const mcpScopes = code === s.aira ? ['catalog:read', 'event:publish'] : ['catalog:read']
    const fields = { code, name, consumerType: 'AGENT', mcpScopes, status: 'ACTIVE' }
    let secret = issued?.find(row => row.kind === 'signing' && row.code === code)?.key
    let mcpKey = issued?.find(row => row.kind === 'mcp' && row.code === code)?.key
    if (!old) {
      const created = await request<{ signingSecret: string; mcpApiKey: string }>('/consumers', 'POST', fields)
      secret = created.signingSecret
      mcpKey = created.mcpApiKey
    } else {
      if (old.consumerType !== fields.consumerType || old.status !== fields.status || !isDeepStrictEqual(old.mcpScopes, mcpScopes)) {
        await request('/consumers/' + old.id, 'PATCH', fields)
      }
      const rotate = (kind: string) => request<{ secret: string }>('/consumers/' + old.id + '/rotate-secret', 'POST', { kind })
      secret ??= (await rotate('signing')).secret
      mcpKey ??= (await rotate('mcp')).secret
    }
    signing.set(code, secret)
    if (code === s.aira) airaMcpKey = mcpKey
  }
  return { apiKey, airaMcpKey, signing }
}

export async function subscribe(request: Request, s: Scenario, urls: Map<string, string>) {
  const subs = await request<Subscription[]>('/subscriptions')
  for (const [consumerCode, eventType, filterExpr, name] of [
    [s.aira, s.rootType, '', '入职里程碑分析'], [s.it, s.rootType, "data.milestone == 'DAY_1'", '首日设备准备'],
    [s.care, s.followupType, '', '试用期面谈跟进'], [s.mentor, s.followupType, "data.riskLevel == 'HIGH'", '核心岗位导师分配'],
  ]) {
    const existing = subs.find(row => row.consumerCode === consumerCode && row.eventType === eventType)
    const fields = { name, consumerCode, eventType, filterExpr, status: 'ACTIVE', sinkType: 'webhook',
      sinkConfig: { url: urls.get(consumerCode), method: 'POST' } }
    if (existing) await request('/subscriptions/' + existing.id, 'PATCH', fields)
    else await request('/subscriptions', 'POST', fields)
  }
}
