import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { activeVersion } from '@hrmc/shared'
import type { AuditLog, Delivery, JsonObject, PublishResult, Schema, TraceResponse } from '@hrmc/shared'
import { createAiraAgent } from './services/airaAgent'
import { allocateEquipment, assignMentor, scheduleCare } from './services/downstreamAgents'
import { publishOnboarding } from './services/ecProducer'
import { report, step } from './shared/logger'
import type { CloudEvent, Receipt } from './shared/types'
import { startWebhook } from './shared/webhook'
import { controlPlane, provision, scenario, startEmbedded, subscribe } from './setup'
import type { OnClose, Scenario } from './setup'

const help = `员工首日入职 · HR Event Center 端到端示例

用法  npm run example:onboarding -- [选项]
      npm run example:onboarding:ui

  --ui, --keep-alive     内置模式下保留管理台，按 Ctrl+C 清理并退出
  --port <number>        内置服务端口，默认随机，管理台默认 3099
  --server-url <url>     使用外部 Event Center，也可设置 EVENT_CENTER_URL
  --admin-token <token>  外部控制面 Bearer 凭证，也可设置 ADMIN_TOKEN
  --help, -h             显示帮助

内置模式从仓库根目录 .env 读取 DATABASE_URL，运行结束后删除本次临时 Schema。`

export function parseCli(argv: string[], env: NodeJS.ProcessEnv = process.env) {
  const { values } = parseArgs({ args: argv, options: {
    help: { type: 'boolean', short: 'h' }, ui: { type: 'boolean' }, 'keep-alive': { type: 'boolean' },
    port: { type: 'string' }, 'server-url': { type: 'string' }, 'admin-token': { type: 'string' },
  } })
  const serverUrl = values['server-url'] ?? env.EVENT_CENTER_URL
  if (serverUrl && !['http:', 'https:'].includes(new URL(serverUrl).protocol)) throw new Error('--server-url 需要 HTTP(S) 地址')
  const ui = !serverUrl && !!(values.ui || values['keep-alive'])
  const port = values.port ?? (ui ? '3099' : '0')
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('--port 需要 0 到 65535 之间的整数')
  return { help: !!values.help, ui, port: Number(port), serverUrl, adminToken: values['admin-token'] ?? env.ADMIN_TOKEN ?? '' }
}

type Request = ReturnType<typeof controlPlane>
type McpAudit = AuditLog & { resourceType: string; resourceId: string }

async function readToolAudits(request: Request, s: Scenario, after: bigint) {
  const logs = (await request<McpAudit[]>('/audit-logs')).reverse()
  const expected = ['list_event_catalog', 'get_event_schema', 'publish_event', 'publish_event']
  const matched: McpAudit[] = []
  for (const log of logs) {
    const resource = log.action === 'list_event_catalog' ? 'catalog' : s.followupType
    if (BigInt(log.id) > after && log.actor === s.aira && log.resourceType === 'mcp' &&
      log.resourceId === resource && log.action === expected[matched.length] && log.result === 'OK') matched.push(log)
  }
  assert.deepEqual(matched.map(a => a.action), expected, '本次运行缺少成功的 Aira 工具调用审计')
  return matched
}

async function waitForTrace(request: Request, root: PublishResult, aira: ReturnType<typeof createAiraAgent>, signal: AbortSignal) {
  const deadline = Date.now() + 20_000
  let status = ''
  do {
    const trace = await request<TraceResponse>('/instances/' + encodeURIComponent(root.eventId) + '/trace')
    const processed = aira.processed(root.eventId)
    const failed = trace.deliveries.find(d => d.deliveryStatus === 'DLQ' || d.deliveryStatus === 'FAILED')
    if (failed) throw new Error(failed.consumerCode + ' 投递失败 · ' + failed.lastError)
    const terminal = trace.deliveries.every(d => d.deliveryStatus === 'DELIVERED' || d.deliveryStatus === 'FILTERED_OUT')
    if (processed && trace.instances.length >= 3 && trace.deliveries.length >= 6 && terminal) return trace
    status = trace.instances.length + ' 个事件 · ' + trace.deliveries.map(d => d.consumerCode + ' ' + d.deliveryStatus).join(', ')
    await delay(100, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error('等待因果链路超时 · ' + status)
}

export function verifyTrace(trace: TraceResponse, root: PublishResult, s: Scenario, receipts: Receipt[]) {
  assert.equal(trace.traceId, root.traceId)
  assert.equal(trace.instances.length, 3, '同一 trace 应有 3 个事件')
  assert.equal(trace.deliveries.length, 6, '应有 6 条路由结果')
  const parent = trace.instances.find(e => e.id === root.eventId)
  assert.ok(parent, '缺少入职根事件')
  assert.equal(parent.eventType, s.rootType)
  assert.equal(parent.sourceCode, s.ecCode)
  assert.equal(parent.hopCount, 0)
  assert.equal(parent.parentId, undefined)
  assert.equal(parent.data.milestone, 'DAY_1')

  function checkDelivery(eventId: string, code: string, status: Delivery['deliveryStatus']) {
    const rows = trace.deliveries.filter(d => d.eventId === eventId && d.consumerCode === code)
    assert.equal(rows.length, 1, '投递条数异常 · ' + code)
    const [row] = rows
    assert.equal(row.deliveryStatus, status, code + ' 投递状态')
    const received = receipts.filter(r => r.deliveryId === row.id)
    if (status === 'FILTERED_OUT') {
      assert.equal(received.length, 0, '过滤事件不应有本地回执')
      assert.equal(row.attempts.length, 0)
      assert.match(row.lastError ?? '', /CEL 返回 false/, '导师路由应由 CEL 条件排除')
    } else {
      assert.equal(row.attempts.at(-1)?.httpStatus, 202)
      assert.equal(received.length, 1, code + ' 应有一条本地回执')
      assert.equal(received[0].eventId, eventId)
      assert.equal(received[0].consumerCode, code)
      assert.equal(received[0].traceId, trace.traceId)
      assert.equal(received[0].signatureVerified, true)
    }
  }
  checkDelivery(parent.id, s.aira, 'DELIVERED')
  checkDelivery(parent.id, s.it, 'DELIVERED')
  for (const event of trace.instances) {
    assert.equal(event.traceId, root.traceId)
    assert.equal(event.validationStatus, 'VALID')
  }
  for (const [empId, riskLevel] of [['E200101', 'HIGH'], ['E200102', 'MEDIUM']]) {
    const child = trace.instances.find(e => e.data.empId === empId)
    assert.ok(child, '缺少 ' + empId + ' 的跟进待办')
    assert.equal(child.eventType, s.followupType)
    assert.equal(child.sourceCode, s.aira)
    assert.equal(child.parentId, root.eventId)
    assert.equal(child.hopCount, 1)
    assert.equal(child.data.riskLevel, riskLevel)
    checkDelivery(child.id, s.care, 'DELIVERED')
    checkDelivery(child.id, s.mentor, riskLevel === 'HIGH' ? 'DELIVERED' : 'FILTERED_OUT')
  }
  assert.equal(receipts.filter(r => r.traceId === root.traceId).length, 5, '本链路应有 5 条已验签回执')
}

async function run(options: ReturnType<typeof parseCli>, signal: AbortSignal, onClose: OnClose) {
  const external = !!options.serverUrl
  const s = scenario(external)
  step(external ? '连接外部 Event Center' : '启动隔离的 Event Center')
  const embedded = external ? undefined : await startEmbedded(options.port, options.ui, signal, onClose)
  const origin = embedded?.origin ?? new URL(options.serverUrl!).origin
  if (external) {
    const health = await fetch(new URL('/health', origin), { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
    if (!health.ok || (await health.json()).status !== 'ok') throw new Error('Event Center 健康检查失败 · ' + origin)
  }
  const request = controlPlane(origin, embedded?.adminToken ?? options.adminToken, signal)
  const keys = await provision(request, s, embedded?.issued)
  const aira = createAiraAgent(origin, keys.airaMcpKey, s.followupType)
  onClose(aira.close)
  const urls = new Map<string, string>()
  const receipts: Receipt[] = []
  async function listen<T extends JsonObject>(code: string, eventType: string, schema: Schema, receive: (e: CloudEvent<T>) => string) {
    signal.throwIfAborted()
    const receiver = await startWebhook({ code, eventType, schema, receive, signingSecret: keys.signing.get(code)!, receipts })
    onClose(receiver.close)
    urls.set(code, receiver.url)
  }
  const onboarding = activeVersion(s.ec).jsonSchema
  const followup = activeVersion(s.followup).jsonSchema
  await listen(s.aira, s.rootType, onboarding, aira.receive)
  await listen(s.it, s.rootType, onboarding, allocateEquipment)
  await listen(s.care, s.followupType, followup, scheduleCare)
  await listen(s.mentor, s.followupType, followup, assignMentor)
  await subscribe(request, s, urls)

  step('员工中心发布 DAY_1 入职事件')
  const previous = await request<AuditLog[]>('/audit-logs')
  const lastAuditId = BigInt(previous[0]?.id ?? 0)
  const root = await publishOnboarding(origin, keys.apiKey, s.rootType, AbortSignal.any([signal, AbortSignal.timeout(5000)]))
  console.log(s.ecCode, '→', s.rootType, '·', root.eventId)
  const trace = await waitForTrace(request, root, aira, signal)
  verifyTrace(trace, root, s, receipts)
  const audits = await readToolAudits(request, s, lastAuditId)
  report(trace, receipts, audits)
  if (options.ui || external) console.log('\n管理台链路 ' + origin + '/traces?event=' + encodeURIComponent(root.eventId))
  if (options.ui) {
    console.log('按 Ctrl+C 退出并清理临时 Schema。')
    signal.throwIfAborted()
    await once(signal, 'abort')
  }
}

async function main() {
  if (process.argv.slice(2).some(arg => arg === '--help' || arg === '-h')) {
    console.log(help)
    return
  }
  const options = parseCli(process.argv.slice(2))
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  const cleanups: (() => Promise<unknown>)[] = []
  try {
    await run(options, shutdown.signal, close => cleanups.push(close))
  } catch (error) {
    if (!shutdown.signal.aborted || !(error instanceof Error && error.name === 'AbortError')) throw error
  } finally {
    // Signals only cancel the run. A single owner unwinds all acquired resources in reverse order.
    for (const close of cleanups.reverse()) {
      try { await close() } catch (error) {
        process.exitCode = 1
        console.error('清理失败', error)
      }
    }
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch(error => {
    console.error('入职示例失败 ·', error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
