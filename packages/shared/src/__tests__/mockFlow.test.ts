import { describe, expect, it } from 'vitest'
import { activeVersion, type JsonObject, type PublishResult, type Subscription } from '../index'
import { MockEngine, STORAGE_KEY } from '../../../../apps/web/src/api/mockEngine'
import { defaultDigest, eventTypes } from '../../../../apps/web/src/api/seedData'
import { windowEnd } from '../../../../apps/web/src/api/routing'

function setup() {
  let now = Date.parse('2026-12-05T12:00:00+08:00')
  const contents = new Map<string, string>()
  const storage = {
    getItem: (key: string) => contents.get(key) ?? null,
    setItem: (key: string, value: string) => {
      contents.set(key, value)
    },
  }
  const engine = new MockEngine(storage, () => now)
  const state = engine.getSnapshot()
  const sample = (type: string) =>
    structuredClone(activeVersion(state.definitions.find((d) => d.eventType === type)!).samplePayload)
  return {
    engine,
    storage,
    contents,
    sample,
    advance: (ms: number) => {
      now += ms
      engine.tick()
    },
  }
}
describe('persisted mock control plane', () => {
  it('seeds the three supported sources and fresh webhook subscriptions over a v3 snapshot', () => {
    const { engine, storage, contents } = setup()
    contents.clear()
    storage.setItem('hrmc.phase1.v3', JSON.stringify({ ...engine.getSnapshot(), sources: [], subscriptions: [] }))
    const { sources, subscriptions } = new MockEngine(storage).getSnapshot()
    expect(contents.has('hrmc.phase1.v4')).toBe(true)
    expect(sources.map((source) => source.code)).toEqual(['ec-core', 'feishu-hr', 'agent-aira'])
    expect(sources.find((source) => source.code === 'ec-core')?.sourceKind).toBe('SERVICE')
    expect(subscriptions.find((s) => s.id === 'sub-payroll')).toMatchObject({
      sinkType: 'webhook',
      sinkConfig: { url: 'https://sys-payroll.example.test/events', method: 'POST' },
    })
    expect(subscriptions.find((s) => s.id === 'sub-approval')).toMatchObject({
      status: 'PENDING_APPROVAL',
      sinkType: 'webhook',
      sinkConfig: { url: 'https://agent-care.example.test/approvals', method: 'POST' },
    })
  })
  it('denies MCP tools, resources and MCP key rotation to the payroll service', () => {
    const { engine } = setup()
    const payroll = engine.getSnapshot().consumers.find((c) => c.code === 'sys-payroll')!
    expect(payroll).toMatchObject({ consumerType: 'SERVICE', mcpScopes: [] })
    expect(payroll.mcpKeyPrefix).toBeUndefined()
    const forbidden = expect.objectContaining({ code: 'FORBIDDEN', message: '仅 AGENT 类型消费者可调用 MCP 工具' })
    expect(() => engine.callTool(payroll.code, 'query_event_history', {})).toThrow(forbidden)
    expect(() => engine.readResource(payroll.code, 'hrmc://catalog/events')).toThrow(forbidden)
    expect(() => engine.readResource(payroll.code, 'hrmc://catalog/events/' + eventTypes.ec)).toThrow(forbidden)
    expect(() => engine.rotateKey(payroll.code, 'mcp')).toThrow(
      expect.objectContaining({ code: 'INVALID_CONSUMER', message: '仅 AGENT 类型消费者支持 MCP Key' })
    )
    expect(engine.rotateKey(payroll.code, 'signing')).toMatch(/^sig_/)
  })
  it('strips MCP fields on service registration and when an agent becomes a service', () => {
    const { engine, storage } = setup()
    const agent = engine.getSnapshot().consumers.find((c) => c.code === 'agent-it')!
    const code = 'new-service'
    const saved = () => engine.getSnapshot().consumers.find((c) => c.code === code)!
    engine.saveConsumer({ ...agent, id: '', code, consumerType: 'SERVICE' })
    expect(saved().mcpScopes).toEqual([])
    expect(saved().mcpKeyPrefix).toBeUndefined()

    engine.saveConsumer({ ...saved(), consumerType: 'AGENT', mcpScopes: ['catalog:read'] })
    expect(saved().mcpKeyPrefix).toMatch(/^hrmc_mcp_/)
    expect(engine.callTool(code, 'list_event_catalog', { category: 'onboarding' })).toHaveLength(1)

    engine.saveConsumer({ ...saved(), consumerType: 'SERVICE' })
    expect(saved().mcpScopes).toEqual([])
    expect(saved().mcpKeyPrefix).toBeUndefined()
    const restored = new MockEngine(storage).getSnapshot().consumers.find((c) => c.code === code)
    expect(restored).toMatchObject({ consumerType: 'SERVICE', mcpScopes: [] })
    expect(restored).not.toHaveProperty('mcpKeyPrefix')
  })
  it('delivers the full EC payload to matching webhooks, completes Aira callback and forwards to Care', () => {
    const { engine, sample, advance, storage } = setup()
    const input = {
      eventType: eventTypes.ec,
      data: { ...sample(eventTypes.ec), milestone: 'DAY_1' },
      idempotencyKey: 'demo-key',
    }
    const before = engine.getSnapshot()
    const filter = before.subscriptions.find((s) => s.id === 'sub-it')!.filterExpr
    expect(engine.previewFilter(filter, input.data)).toEqual({ matched: true })
    expect(engine.previewFilter(filter, sample(eventTypes.ec))).toEqual({ matched: false })
    expect(engine.dryRun(input).routes.filter((r) => r.matched)).toHaveLength(2)
    expect(engine.dryRun({ ...input, data: sample(eventTypes.ec) }).routes).toContainEqual({
      subscriptionId: 'sub-it',
      consumerCode: 'agent-it',
      matched: false,
      reason: 'CEL 返回 false · ' + filter,
    })
    expect(engine.getSnapshot()).toBe(before)
    const root = engine.publishEvent(input)
    expect(root).toMatchObject({ hopCount: 0, matchedSubscriptions: 2, deduplicated: false })
    expect(engine.publishEvent(input)).toMatchObject({ eventId: root.eventId, deduplicated: true })
    const deliveries = engine.getSnapshot().deliveries.filter((d) => d.eventIds.includes(root.eventId))
    const itDelivery = deliveries.find((d) => d.consumerCode === 'agent-it')!
    const itData = itDelivery.deliveredPayloadSnapshot!.data as JsonObject
    expect(itDelivery).toMatchObject({ deliveryStatus: 'DELIVERED', attempts: [{ httpStatus: 202 }] })
    expect(itData).toEqual(input.data)
    expect(itData.employees).not.toBe(engine.getSnapshot().instances[0].data.employees)
    expect(deliveries.find((d) => d.consumerCode === 'agent-aira')?.callbackStatus).toBe('PROCESSING')
    advance(1600)
    const aira = engine
      .getSnapshot()
      .deliveries.find((d) => d.consumerCode === 'agent-aira' && d.eventIds.includes(root.eventId))!
    expect(aira).toMatchObject({ callbackStatus: 'SUCCEEDED', callbackSummary: { notifiedHrbpCount: 3 } })
    const input2 = { eventType: eventTypes.followup, causationId: root.eventId, data: sample(eventTypes.followup) }
    const child = engine.callTool('agent-aira', 'publish_event', input2) as PublishResult
    expect(child).toMatchObject({ correlationId: root.correlationId, hopCount: 1, matchedSubscriptions: 1 })
    const care = engine.getSnapshot().deliveries.find((d) => d.eventIds.includes(child.eventId))!
    expect(care.consumerCode).toBe('agent-care')
    engine.callTool('agent-care', 'report_delivery_result', {
      deliveryId: care.id,
      status: 'SUCCEEDED',
      summary: { message: '跟进完成' },
    })
    const restored = new MockEngine(storage)
    expect(restored.getSnapshot().deliveries.find((d) => d.id === care.id)).toMatchObject({
      callbackStatus: 'SUCCEEDED',
      callbackSummary: { message: '跟进完成' },
    })
    expect(() =>
      engine.callTool('agent-aira', 'publish_event', { ...input2, causationId: child.eventId })
    ).toThrow(expect.objectContaining({ code: 'LOOP_DETECTED' }))
    expect(engine.getSnapshot().auditLogs[0].result).toBe('LOOP_DETECTED')
  })
  it('lists catalog and versioned schema and enforces scopes, callback ownership and history filters', () => {
    const { engine } = setup()
    expect(engine.callTool('agent-it', 'list_event_catalog', { category: 'onboarding' })).toHaveLength(1)
    expect(
      engine.callTool('agent-it', 'get_event_schema', { eventType: eventTypes.ec, version: 'v1' })
    ).toMatchObject({ version: 'v1' })
    const history = engine.callTool('agent-it', 'query_event_history', {}) as {
      eventId: string
      data: JsonObject
      eventType: string
    }[]
    expect(history.length).toBeGreaterThan(0)
    for (const row of history) {
      expect(row.eventType).toBe(eventTypes.ec)
      expect(row.data.milestone).toBe('DAY_1')
      const event = engine.getSnapshot().instances.find((e) => e.id === row.eventId)!
      expect(row.data).toEqual(event.data)
      expect(row.data.employees).not.toBe(event.data.employees)
    }
    expect(() => engine.callTool('agent-it', 'publish_event', {})).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' })
    )
    const id = engine.getSnapshot().deliveries.find((d) => d.consumerCode === 'agent-care')!.id
    expect(() =>
      engine.callTool('agent-aira', 'report_delivery_result', { deliveryId: id, status: 'SUCCEEDED' })
    ).toThrow(expect.objectContaining({ code: 'FORBIDDEN' }))
  })
  it('retries a DLQ delivery, replays to the selected subscription or all matches, and restores state', () => {
    const { engine, storage } = setup()
    const old = engine.getSnapshot().deliveries.find((d) => d.deliveryStatus === 'DLQ')!
    engine.retry([old.id])
    expect(engine.getSnapshot().deliveries.find((d) => d.id === old.id)).toMatchObject({
      deliveryStatus: 'DELIVERED',
      attempts: [...old.attempts, expect.objectContaining({ attemptNo: 4, httpStatus: 202 })],
    })
    const [replay] = engine.replay(old.eventIds, old.subscriptionId)
    expect(engine.getSnapshot().instances[0]).toMatchObject({
      isReplay: true,
      replayedFromEventId: old.eventIds[0],
    })
    expect(engine.getSnapshot().deliveries.filter((d) => d.eventIds.includes(replay.eventId))).toMatchObject([
      { deliveryStatus: 'DELIVERED', subscriptionId: old.subscriptionId, attempts: [{ httpStatus: 202 }] },
    ])
    const [all] = engine.replay(old.eventIds)
    expect(all.matchedSubscriptions).toBe(2)
    const aira = engine.getSnapshot().deliveries.find(
      (d) => d.consumerCode === 'agent-aira' && d.eventIds.includes(all.eventId)
    )
    expect(aira).toMatchObject({ deliveryStatus: 'DELIVERED', callbackStatus: 'PROCESSING' })
    const restored = new MockEngine(storage)
    expect(restored.getSnapshot()).toEqual(JSON.parse(storage.getItem(STORAGE_KEY)!))
    restored.reset()
    engine.refresh()
    expect(engine.getSnapshot().deliveries.some((d) => d.deliveryStatus === 'DLQ')).toBe(true)
    expect(engine.getSnapshot().instances.some((e) => e.id === replay.eventId)).toBe(false)
  })
  it('activates new subscriptions and enforces source toggles and atomic validation failures', () => {
    const { engine, sample } = setup()
    const input = { eventType: eventTypes.followup, data: sample(eventTypes.followup) }
    const sub: Subscription = {
      ...engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-care')!,
      id: '',
      name: '新关怀订阅',
      status: 'PENDING_APPROVAL',
    }
    engine.saveSubscription(sub)
    const created = engine.getSnapshot().subscriptions[0]
    expect(created.status).toBe('ACTIVE')
    expect(engine.publishEvent(input).matchedSubscriptions).toBe(2)
    const previous = engine.getSnapshot()
    expect(() => engine.publishEvent({ ...input, data: {} })).toThrow()
    expect(engine.getSnapshot()).toBe(previous)
    engine.toggleSource('agent-aira')
    expect(() => engine.publishEvent(input)).toThrow(expect.objectContaining({ code: 'SOURCE_DISABLED' }))
  })
  it('requires an active, matching subscription for event history and delivery callbacks', () => {
    const { engine, sample } = setup()
    const eventType = eventTypes.approval
    const sub = engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-approval')!
    const edit: Subscription = { ...sub, filterExpr: "data.status == 'APPROVED'", status: 'ACTIVE' }
    engine.saveSubscription(edit)
    const history = () => engine.callTool('agent-care', 'query_event_history', { eventType })
    const data = sample(eventType)
    expect(engine.publishEvent({ eventType, data }).matchedSubscriptions).toBe(0)
    expect(history()).toEqual([])
    engine.transitionSubscription(sub.id, 'approve')
    const hit = engine.publishEvent({ eventType, data })
    const miss = engine.publishEvent({ eventType, data: { ...data, status: 'REJECTED' } })
    expect(history()).toContainEqual(expect.objectContaining({ eventId: hit.eventId, data }))
    expect(history()).not.toContainEqual(expect.objectContaining({ eventId: miss.eventId }))
    const delivery = engine.getSnapshot().deliveries.find((d) => d.eventIds.includes(miss.eventId))!
    expect(delivery.deliveryStatus).toBe('FILTERED_OUT')
    expect(() =>
      engine.callTool('agent-care', 'report_delivery_result', { deliveryId: delivery.id, status: 'SUCCEEDED' })
    ).toThrow(expect.objectContaining({ code: 'INVALID_DELIVERY' }))
    expect(engine.callTool('agent-it', 'query_event_history', { eventType })).toEqual([])
    engine.transitionSubscription(sub.id, 'pause')
    engine.saveSubscription(edit)
    expect(history()).toEqual([])
    engine.transitionSubscription(sub.id, 'resume')
    expect(history()).toContainEqual(expect.objectContaining({ eventId: hit.eventId }))
  })
  it('rejects the pending subscription and prevents subsequent approval', () => {
    const { engine } = setup()
    engine.transitionSubscription('sub-approval', 'reject')
    expect(engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-approval')?.status).toBe('REJECTED')
    expect(() => engine.transitionSubscription('sub-approval', 'approve')).toThrow(
      expect.objectContaining({ code: 'INVALID_STATE' })
    )
  })
  it('groups Digest events by department and delivers full payloads on capacity or window expiry', () => {
    const { engine, sample, advance } = setup()
    const payroll = engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-payroll')!
    engine.saveSubscription({
      ...payroll,
      digestConfig: { ...defaultDigest, maxBatchSize: 2, intervalSeconds: 60 },
    })
    const input = { eventType: eventTypes.org, data: { ...sample(eventTypes.org), departmentCode: 'DEPT-NEW' } }
    const first = engine.publishEvent(input)
    expect(engine.getSnapshot().deliveries[0].deliveryStatus).toBe('PENDING')
    const other = engine.publishEvent({ ...input, data: { ...input.data, departmentCode: 'DEPT-OTHER' } })
    const second = engine.publishEvent(input)
    expect(engine.getSnapshot().deliveries.find((d) => d.eventIds.includes(first.eventId))).toMatchObject({
      deliveryStatus: 'DELIVERED',
      eventIds: [first.eventId, second.eventId],
      deliveredPayloadSnapshot: {
        count: 2,
        events: [{ id: first.eventId, data: input.data }, { id: second.eventId, data: input.data }],
      },
    })
    const otherDelivery = () => engine.getSnapshot().deliveries.find((d) => d.eventIds.includes(other.eventId))!
    expect(otherDelivery().deliveryStatus).toBe('PENDING')
    advance(61000)
    expect(otherDelivery()).toMatchObject({ deliveryStatus: 'DELIVERED', attempts: [{ httpStatus: 202 }] })
  })
  it('returns per-event batch results and scoped resource/trace views', () => {
    const { engine, sample } = setup()
    const valid = { eventType: eventTypes.ec, data: sample(eventTypes.ec) }
    const rows = engine.publishBatch([valid, { ...valid, data: {} }])
    expect(rows).toMatchObject([{ ok: true }, { ok: false, error: { code: 'SCHEMA_VALIDATION_FAILED' } }])
    expect(() => engine.publishBatch(Array(101).fill(valid))).toThrow()
    expect(engine.readResource('agent-it', 'hrmc://catalog/events/' + eventTypes.ec)).toMatchObject({
      eventType: eventTypes.ec,
      version: 'v2',
    })
    const child = engine.getSnapshot().instances.find((e) => e.causationId)!
    const trace = engine.getTrace(child.id)
    expect(trace.instances.map((e) => e.id)).toContain(child.causationId)
    expect(trace.deliveries.some((d) => d.consumerCode === 'agent-care')).toBe(true)
  })
  it('retains an explicit MCP callback when the automatic callback comes due', () => {
    const { engine, sample, advance } = setup()
    const result = engine.publishEvent({ eventType: eventTypes.ec, data: sample(eventTypes.ec) })
    const delivery = engine
      .getSnapshot()
      .deliveries.find((d) => d.consumerCode === 'agent-aira' && d.eventIds.includes(result.eventId))!
    engine.callTool('agent-aira', 'report_delivery_result', {
      deliveryId: delivery.id,
      status: 'PROCESSING',
      summary: { stage: '待人工跟进' },
    })
    advance(3000)
    expect(engine.getSnapshot().deliveries.find((d) => d.id === delivery.id)).toMatchObject({
      callbackStatus: 'PROCESSING',
      callbackSummary: { stage: '待人工跟进' },
    })
  })
  it('keeps state atomic on storage failure and recovers a truncated snapshot', () => {
    const { storage, sample } = setup()
    storage.setItem(STORAGE_KEY, '{')
    const engine = new MockEngine(storage)
    const before = engine.getSnapshot()
    storage.setItem = () => {
      throw new Error('storage quota')
    }
    expect(() => engine.publishEvent({ eventType: eventTypes.ec, data: sample(eventTypes.ec) })).toThrow(
      'storage quota'
    )
    expect(engine.getSnapshot()).toBe(before)
  })
  it('resolves numeric cron schedules and rejects invalid ranges', () => {
    const start = new Date(2026, 11, 5, 8, 15).getTime()
    expect(windowEnd({ ...defaultDigest, windowType: 'CRON', cron: '0 9 * * *' }, start)).toBe(
      new Date(2026, 11, 5, 9).getTime()
    )
    expect(() => windowEnd({ ...defaultDigest, windowType: 'CRON', cron: '61 9 * * *' }, start)).toThrow()
  })
  it('delivers an open Digest batch when its cron boundary is reached', () => {
    const { engine, sample, advance } = setup()
    const payroll = engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-payroll')!
    engine.saveSubscription({
      ...payroll,
      digestConfig: { ...defaultDigest, windowType: 'CRON', cron: '* * * * *' },
    })
    const data = { ...sample(eventTypes.org), departmentCode: 'DEPT-CRON' }
    const { eventId } = engine.publishEvent({ eventType: eventTypes.org, data })
    const delivery = () => engine.getSnapshot().deliveries.find((d) => d.eventIds.includes(eventId))!
    advance(59000)
    expect(delivery()).toMatchObject({ deliveryStatus: 'PENDING', attempts: [] })
    advance(1000)
    expect(delivery()).toMatchObject({
      deliveryStatus: 'DELIVERED',
      attempts: [{ httpStatus: 202 }],
      deliveredPayloadSnapshot: { count: 1, events: [{ id: eventId, data }] },
    })
  })
  it.each([undefined, '', null])('omits a cleared webhook timeout of %s', (timeout) => {
    const { engine } = setup()
    const sub = engine.getSnapshot().subscriptions.find((row) => row.id === 'sub-approval')!
    const sinkConfig = { ...sub.sinkConfig }
    Object.assign(sinkConfig, { timeout })
    engine.saveSubscription({ ...sub, sinkConfig })
    const saved = engine.getSnapshot().subscriptions.find((row) => row.id === sub.id)!
    expect(saved.sinkConfig).toStrictEqual({ url: sub.sinkConfig.url, method: 'POST' })
  })
  it('validates schema versions and source credentials, persists only masked credentials', () => {
    const { engine, contents } = setup()
    const def = engine.getSnapshot().definitions[0]
    const current = activeVersion(def)
    expect(engine.publishVersion(def.eventType, current.jsonSchema, current.samplePayload, '校对字段')).toBe('v3')
    expect(() => engine.publishVersion(def.eventType, current.jsonSchema, {}, '缺失字段')).toThrow()
    const source = engine.getSnapshot().sources.find((s) => s.code === 'feishu-hr')!
    engine.saveSource({ ...source, config: { ...source.config, appSecret: 'sample-private-value' } })
    const key = engine.rotateKey('ec-core', 'source')
    expect(contents.get(STORAGE_KEY)).not.toContain('sample-private-value')
    expect(contents.get(STORAGE_KEY)).not.toContain(key)
  })
})
