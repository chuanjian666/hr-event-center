import { createHmac } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { activeVersion } from '@hrmc/shared'
import type { TraceResponse } from '@hrmc/shared'
import { parseCli, verifyTrace } from '../run'
import { scenario } from '../setup'
import { analyzeEmployee, createAiraAgent } from '../services/airaAgent'
import { firstDayBatch } from '../services/ecProducer'
import { renderTrace } from '../shared/logger'
import type { Receipt } from '../shared/types'
import { parseCloudEvent, verifySignature } from '../shared/webhook'

const envelope = { specversion: '1.0' as const, id: 'root', traceid: 'trace1', source: 'ec-core',
  type: 'ec.onboarding.milestone.reminder', hopcount: 0, data: firstDayBatch() }
const raw = JSON.stringify(envelope, null, 2)
const now = 1_800_000_000
const secret = 'example-test-signing-secret'
const sign = (ts: string) => 'v1=' + createHmac('sha256', secret).update(ts + '.' + raw).digest('hex')

describe('Webhook', () => {
  it.each([0, -300, 300, -301, 301])('checks the timestamp window including both boundaries (%i)', skew => {
    const ts = String(now + skew)
    expect(verifySignature(secret, ts, sign(ts), raw, 300, now)).toBe(Math.abs(skew) <= 300)
  })
  it.each(['', '1800000000.0', '1.8e9', ' 1800000000', '9007199254740992'])('rejects invalid timestamps (%s)', ts => {
    expect(verifySignature(secret, ts, sign(ts), raw, 300, now)).toBe(false)
  })
  it('authenticates the exact original UTF-8 JSON before decoding it', () => {
    const ts = String(now)
    const signature = sign(ts)
    expect(verifySignature(secret, ts, signature, raw, 300, now)).toBe(true)
    expect(verifySignature(secret, ts, signature, JSON.stringify(envelope), 300, now)).toBe(false)
    expect(verifySignature('wrong key', ts, signature, raw, 300, now)).toBe(false)
    expect(verifySignature(secret, ts, signature.slice(0, -1), raw, 300, now)).toBe(false)
    expect(verifySignature(secret, ts, undefined, raw, 300, now)).toBe(false)
    expect(parseCloudEvent(raw)).toEqual(envelope)
  })
  it.each(['id', 'type', 'source', 'traceid', 'data', 'specversion'])('rejects envelopes missing %s', field => {
    expect(() => parseCloudEvent(JSON.stringify({ ...envelope, [field]: undefined }))).toThrow()
  })
})

describe('Aira', () => {
  it('creates distinct follow-ups and retains the HRBP for each employee', () => {
    expect(firstDayBatch().employees.map(analyzeEmployee)).toEqual([
      { empId: 'E200101', hrbpId: 'BP021', riskLevel: 'HIGH', reason: expect.stringContaining('技术导师') },
      { empId: 'E200102', hrbpId: 'BP048', riskLevel: 'MEDIUM', reason: expect.stringContaining('面谈') },
    ])
  })
  it('returns before connecting and exposes a later MCP error to the orchestrator', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect').mockRejectedValue(new Error('MCP offline'))
    const agent = createAiraAgent('http://127.0.0.1', 'test-key', 'aira.probation.followup.created')
    try {
      agent.receive(envelope)
      expect(connect).not.toHaveBeenCalled()
      expect(agent.processed(envelope.id)).toBe(false)
      await setImmediate()
      expect(() => agent.processed(envelope.id)).toThrow('MCP offline')
    } finally {
      connect.mockRestore()
      await agent.close()
    }
  })
  it('discovers the external contract and publishes one idempotent child per employee after redelivery', async () => {
    const s = scenario(true)
    const connect = vi.spyOn(Client.prototype, 'connect').mockResolvedValue(undefined)
    const call = vi.spyOn(Client.prototype, 'callTool').mockImplementation(async ({ name }) => {
      const answers: Record<string, unknown> = {
        list_event_catalog: [{ eventType: s.followupType }],
        get_event_schema: { eventType: s.followupType, jsonSchema: activeVersion(s.followup).jsonSchema },
        publish_event: { hopCount: 1 },
      }
      return { content: [{ type: 'text', text: JSON.stringify(answers[name]) }] }
    })
    const agent = createAiraAgent('http://127.0.0.1', 'test-key', s.followupType)
    try {
      const event = { ...envelope, source: s.ecCode, type: s.rootType }
      agent.receive(event)
      agent.receive(event)
      await setImmediate()
      expect(agent.processed(event.id)).toBe(true)
      expect(call.mock.calls.map(([req]) => req.name)).toEqual([
        'list_event_catalog', 'get_event_schema', 'publish_event', 'publish_event',
      ])
      expect(call.mock.calls.slice(2).map(([req]) => req.arguments)).toEqual(event.data.employees.map(employee => ({
        eventType: s.followupType, parentId: event.id, subject: employee.empId,
        idempotencyKey: event.id + ':' + employee.empId, data: analyzeEmployee(employee),
      })))
    } finally {
      call.mockRestore()
      connect.mockRestore()
      await agent.close()
    }
  })
})

describe('trace report', () => {
  const s = scenario(false)
  const root = { eventId: 'root', traceId: 'trace1', hopCount: 0, validationStatus: 'VALID' as const,
    deduplicated: false, matchedSubscriptions: 2 }
  const parent = { ...root, id: root.eventId, eventType: s.rootType, schemaVersion: 'v2', sourceCode: s.ecCode,
    validationErrors: [], data: envelope.data, occurredAt: 'today', receivedAt: 'today', isReplay: false }
  const children = firstDayBatch().employees.map(e => ({ ...parent, id: e.empId, parentId: parent.id, hopCount: 1,
    eventType: s.followupType, sourceCode: s.aira, data: analyzeEmployee(e) }))
  function fixture() {
    const trace: TraceResponse = { traceId: root.traceId, instances: [...children, parent], deliveries: [] }
    const receipts: Receipt[] = []
    for (const event of trace.instances) {
      for (const code of event.parentId ? [s.care, s.mentor] : [s.it, s.aira]) {
        const filtered = code === s.mentor && event.data.riskLevel === 'MEDIUM'
        const id = event.id + '/' + code
        trace.deliveries.push({ id, subscriptionId: code, consumerCode: code, eventId: event.id, createdAt: 'today',
          lastError: filtered ? "CEL 返回 false · data.riskLevel == 'HIGH'" : undefined,
          deliveryStatus: filtered ? 'FILTERED_OUT' : 'DELIVERED', attempts: filtered ? [] : [
            { attemptNo: 1, httpStatus: 202, latencyMs: 7, responseBody: 'Accepted', attemptedAt: 'today' },
          ] })
        if (!filtered) receipts.push({ eventId: event.id, traceId: trace.traceId, deliveryId: id, consumerCode: code,
          signatureVerified: true, action: '回执 ' + code })
      }
    }
    return { trace, receipts }
  }
  it('renders an unsorted trace as a causal tree with actual HTTP attempts and actions', () => {
    const { trace, receipts } = fixture()
    verifyTrace(trace, root, s, receipts)
    const tree = renderTrace(trace, receipts)
    expect(tree.indexOf(s.rootType)).toBeLessThan(tree.indexOf(s.followupType))
    expect(tree).toContain('    +-- ' + s.followupType + ' · E200101 HIGH')
    expect(tree).toContain('agent-care · DELIVERED · HTTP 202 · 7 ms · HMAC ✓ · 回执 agent-care')
    expect(tree).toContain('agent-mentor · FILTERED_OUT · 无 HTTP 调用')
    expect(tree).toContain('hopCount 1')
  })
  it('detects a missing receipt and a child attached to the wrong event', () => {
    const { trace, receipts } = fixture()
    expect(() => verifyTrace(trace, root, s, receipts.slice(1))).toThrow()
    trace.instances[0].parentId = 'other'
    expect(() => verifyTrace(trace, root, s, receipts)).toThrow()
  })
})

describe('CLI', () => {
  it('selects standalone defaults and supports UI aliases and explicit ports', () => {
    expect(parseCli([], {})).toMatchObject({ port: 0, ui: false, serverUrl: undefined })
    expect(parseCli(['--ui'], {})).toMatchObject({ port: 3099, ui: true })
    expect(parseCli(['--keep-alive', '--port', '0'], {})).toMatchObject({ port: 0, ui: true })
    for (const flag of ['-h', '--help']) expect(parseCli([flag], {}).help).toBe(true)
  })
  it('reads external configuration and gives CLI arguments precedence', () => {
    const env = { EVENT_CENTER_URL: 'http://localhost:3001', ADMIN_TOKEN: 'env' }
    expect(parseCli([], env)).toMatchObject({ serverUrl: env.EVENT_CENTER_URL, adminToken: 'env' })
    expect(parseCli(['--server-url', 'http://localhost:8000', '--admin-token', 'arg', '--ui'], env))
      .toMatchObject({ serverUrl: 'http://localhost:8000', adminToken: 'arg', ui: false })
  })
  it.each(['-1', '1.5', '65536', 'abc'])('rejects invalid port %s', port => {
    expect(() => parseCli(['--port', port], {})).toThrow()
  })
})
