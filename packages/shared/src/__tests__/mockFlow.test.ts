import { describe, expect, it } from 'vitest'
import { activeVersion, sourcePlugins, type EventSource, type JsonObject, type PublishResult, type Subscription } from '../index'
import { MockEngine, STORAGE_KEY } from '../../../../apps/web/src/api/mockEngine'
import { eventTypes } from '../../../../apps/web/src/api/seedData'

const fixedClock = () => Date.parse('2026-12-05T12:00:00+08:00')
function setup(clock = fixedClock) {
  const contents = new Map<string, string>()
  const storage = {
    getItem: (key: string) => contents.get(key) ?? null,
    setItem: (key: string, value: string) => {
      contents.set(key, value)
    },
  }
  const engine = new MockEngine(storage, clock)
  const state = engine.getSnapshot()
  const sample = (type: string) =>
    structuredClone(activeVersion(state.definitions.find((d) => d.eventType === type)!).samplePayload)
  return { engine, storage, contents, sample }
}
describe('persisted mock control plane', () => {
  it('seeds the three supported sources and trimmed MCP scopes over older snapshots', () => {
    const { engine, storage, contents } = setup()
    contents.clear()
    storage.setItem('hrmc.phase1.v5', JSON.stringify({ ...engine.getSnapshot(), sources: [], subscriptions: [] }))
    storage.setItem('hrmc.phase1.v6', JSON.stringify({ ...engine.getSnapshot(), sources: [], subscriptions: [] }))
    storage.setItem('hrmc.phase1.v10', JSON.stringify({ ...engine.getSnapshot(), definitions: [] }))
    // Frozen v7 storage fixture with an open payroll group and a delivery linked to two events.
    storage.setItem(
      'hrmc.phase1.v7',
      atob(
        'eyJzb3VyY2VzIjpbXSwiZGVmaW5pdGlvbnMiOltdLCJjb25zdW1lcnMiOltdLCJzdWJzY3JpcHRpb25zIjpbXSwiaW5zdGFuY2Vz' +
          'IjpbXSwiZGVsaXZlcmllcyI6W3siaWQiOiJkbHZfb2xkIiwic3Vic2NyaXB0aW9uSWQiOiJzdWItcGF5cm9sbCIsImRlbGl2ZXJ5' +
          'TW9kZSI6IkRJR0VTVCIsImRpZ2VzdEJhdGNoSWQiOiJiYXRfb2xkIiwiZXZlbnRJZHMiOlsiZXZ0X2EiLCJldnRfYiJdLCJkZWxp' +
          'dmVyeVN0YXR1cyI6IlBFTkRJTkciLCJhdHRlbXB0cyI6W119XSwiYmF0Y2hlcyI6W3siaWQiOiJiYXRfb2xkIiwic3Vic2NyaXB0' +
          'aW9uSWQiOiJzdWItcGF5cm9sbCIsImV2ZW50SWRzIjpbImV2dF9hIiwiZXZ0X2IiXSwic3RhdHVzIjoiT1BFTiJ9XSwiYXVkaXRM' +
          'b2dzIjpbXX0='
      )
    )
    const { sources, subscriptions, consumers, deliveries } = new MockEngine(storage, fixedClock).getSnapshot()
    expect(STORAGE_KEY).toBe('hrmc.phase1.v11')
    expect(contents.has(STORAGE_KEY)).toBe(true)
    expect(deliveries.length).toBeGreaterThan(0)
    expect(deliveries.every((d) => typeof d.eventId === 'string')).toBe(true)
    expect(sources.map((source) => source.code)).toEqual(['ec-core', 'feishu-hr', 'agent-aira'])
    expect(sources.find((source) => source.code === 'ec-core')?.sourceKind).toBe('SERVICE')
    expect(sources.find((source) => source.code === 'agent-aira')?.name).toBe('Aira HR Agent')
    expect(consumers.find((c) => c.code === 'agent-aira')?.mcpScopes).toEqual(['catalog:read', 'event:publish'])
    expect(consumers.find((c) => c.code === 'agent-it')?.mcpScopes).toEqual(['catalog:read'])
    expect(consumers.find((c) => c.code === 'agent-care')?.mcpScopes).toEqual(['catalog:read'])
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
    expect(() => engine.callTool(payroll.code, 'list_event_catalog', {})).toThrow(forbidden)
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
    expect(engine.callTool(code, 'list_event_catalog', { category: '入职管理' })).toHaveLength(1)

    engine.saveConsumer({ ...saved(), consumerType: 'SERVICE' })
    expect(saved().mcpScopes).toEqual([])
    expect(saved().mcpKeyPrefix).toBeUndefined()
    const restored = new MockEngine(storage, fixedClock).getSnapshot().consumers.find((c) => c.code === code)
    expect(restored).toMatchObject({ consumerType: 'SERVICE', mcpScopes: [] })
    expect(restored).not.toHaveProperty('mcpKeyPrefix')
  })
  it('delivers the full EC payload to matching webhooks and forwards derived events to Care', () => {
    const { engine, sample, storage } = setup()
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
    const deliveries = engine.getSnapshot().deliveries.filter((d) => d.eventId === root.eventId)
    const itDelivery = deliveries.find((d) => d.consumerCode === 'agent-it')!
    const itData = itDelivery.deliveredPayloadSnapshot!.data as JsonObject
    expect('parentid' in itDelivery.deliveredPayloadSnapshot!).toBe(false)
    expect('subject' in itDelivery.deliveredPayloadSnapshot!).toBe(false)
    expect(itDelivery).toMatchObject({ deliveryStatus: 'DELIVERED', attempts: [{ httpStatus: 202 }] })
    expect(itData).toEqual(input.data)
    expect(itData.employees).not.toBe(engine.getSnapshot().instances[0].data.employees)
    expect(deliveries.find((d) => d.consumerCode === 'agent-aira')).toMatchObject({
      deliveryStatus: 'DELIVERED',
      attempts: [{ httpStatus: 202 }],
    })
    const input2 = { eventType: eventTypes.followup, parentId: root.eventId, data: sample(eventTypes.followup) }
    const child = engine.callTool('agent-aira', 'publish_event', input2) as PublishResult
    expect(child).toMatchObject({ traceId: root.traceId, hopCount: 1, matchedSubscriptions: 1 })
    const care = engine.getSnapshot().deliveries.find((d) => d.eventId === child.eventId)!
    expect(care).toMatchObject({ consumerCode: 'agent-care', deliveryStatus: 'DELIVERED' })
    expect(care.deliveredPayloadSnapshot).toMatchObject({ traceid: root.traceId, parentid: root.eventId })
    expect('subject' in care.deliveredPayloadSnapshot!).toBe(false)
    const restored = new MockEngine(storage, fixedClock)
    expect(restored.getSnapshot().deliveries.find((d) => d.id === care.id)).toMatchObject({
      deliveryStatus: 'DELIVERED',
    })
    expect(() =>
      engine.callTool('agent-aira', 'publish_event', { ...input2, parentId: child.eventId })
    ).toThrow(expect.objectContaining({ code: 'LOOP_DETECTED' }))
    expect(engine.getSnapshot().auditLogs[0].result).toBe('LOOP_DETECTED')
  })
  it('lists catalog and versioned schema and enforces MCP scopes and source ownership', () => {
    const { engine, sample } = setup()
    expect(engine.callTool('agent-it', 'list_event_catalog', { category: '入职管理' })).toHaveLength(1)
    expect(
      engine.callTool('agent-it', 'get_event_schema', { eventType: eventTypes.ec, version: 'v1' })
    ).toMatchObject({ version: 'v1' })
    expect(() => engine.callTool('agent-it', 'publish_event', {})).toThrow(
      expect.objectContaining({ code: 'FORBIDDEN' })
    )
    expect(() =>
      engine.callTool('agent-aira', 'publish_event', {
        eventType: eventTypes.ec,
        data: sample(eventTypes.ec),
      })
    ).toThrow(expect.objectContaining({ code: 'FORBIDDEN', message: '该身份无权代表此事件源发布' }))
  })
  it('retries a DLQ delivery, replays to the selected subscription or all matches, and restores state', () => {
    const { engine, storage } = setup()
    const old = engine.getSnapshot().deliveries.find((d) => d.deliveryStatus === 'DLQ')!
    engine.retry([old.id])
    expect(engine.getSnapshot().deliveries.find((d) => d.id === old.id)).toMatchObject({
      deliveryStatus: 'DELIVERED',
      attempts: [...old.attempts, expect.objectContaining({ attemptNo: 4, httpStatus: 202 })],
    })
    const [replay] = engine.replay([old.eventId], old.subscriptionId)
    expect(engine.getSnapshot().instances[0]).toMatchObject({
      isReplay: true,
      replayedFromEventId: old.eventId,
    })
    expect(engine.getSnapshot().deliveries.filter((d) => d.eventId === replay.eventId)).toMatchObject([
      { deliveryStatus: 'DELIVERED', subscriptionId: old.subscriptionId, attempts: [{ httpStatus: 202 }] },
    ])
    const [all] = engine.replay([old.eventId])
    expect(all.matchedSubscriptions).toBe(2)
    const aira = engine.getSnapshot().deliveries.find(
      (d) => d.consumerCode === 'agent-aira' && d.eventId === all.eventId
    )
    expect(aira).toMatchObject({ deliveryStatus: 'DELIVERED' })
    const restored = new MockEngine(storage, fixedClock)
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
  it('requires an active, matching subscription for event routing and delivery', () => {
    const { engine, sample } = setup()
    const eventType = eventTypes.approval
    const sub = engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-approval')!
    const edit: Subscription = { ...sub, filterExpr: "data.status == 'APPROVED'", status: 'ACTIVE' }
    engine.saveSubscription(edit)
    const data = sample(eventType)
    expect(engine.publishEvent({ eventType, data }).matchedSubscriptions).toBe(0)
    engine.transitionSubscription(sub.id, 'approve')
    const hit = engine.publishEvent({ eventType, data })
    const miss = engine.publishEvent({ eventType, data: { ...data, status: 'REJECTED' } })
    expect(engine.getSnapshot().deliveries.find((d) => d.eventId === hit.eventId)).toMatchObject({
      deliveryStatus: 'DELIVERED',
      deliveredPayloadSnapshot: { data },
    })
    expect(engine.getSnapshot().deliveries.find((d) => d.eventId === miss.eventId)).toMatchObject({
      deliveryStatus: 'FILTERED_OUT',
    })
    engine.transitionSubscription(sub.id, 'pause')
    engine.saveSubscription(edit)
    expect(engine.publishEvent({ eventType, data }).matchedSubscriptions).toBe(0)
    engine.transitionSubscription(sub.id, 'resume')
    expect(engine.publishEvent({ eventType, data }).matchedSubscriptions).toBe(1)
  })
  it('rejects the pending subscription and prevents subsequent approval', () => {
    const { engine } = setup()
    engine.transitionSubscription('sub-approval', 'reject')
    expect(engine.getSnapshot().subscriptions.find((s) => s.id === 'sub-approval')?.status).toBe('REJECTED')
    expect(() => engine.transitionSubscription('sub-approval', 'approve')).toThrow(
      expect.objectContaining({ code: 'INVALID_STATE' })
    )
  })
  it('immediately delivers each organization change to payroll as a single CloudEvents 1.0 event', () => {
    const { engine, sample } = setup()
    const data = sample(eventTypes.org)
    const published = engine.publishEvent({ eventType: eventTypes.org, data })
    const deliveries = engine.getTrace(published.eventId).deliveries
    expect(deliveries).toMatchObject([{
      subscriptionId: 'sub-payroll',
      eventId: published.eventId,
      deliveryStatus: 'DELIVERED',
      attempts: [{ httpStatus: 202 }],
      deliveredPayloadSnapshot: { specversion: '1.0', id: published.eventId, type: eventTypes.org, data },
    }])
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
    const child = engine.getSnapshot().instances.find((e) => e.parentId)!
    const trace = engine.getTrace(child.id)
    expect(trace.instances.map((e) => e.id)).toContain(child.parentId)
    expect(trace.deliveries.some((d) => d.consumerCode === 'agent-care')).toBe(true)
  })
  it('keeps state atomic on storage failure and recovers a truncated snapshot', () => {
    const { storage, sample } = setup()
    storage.setItem(STORAGE_KEY, '{')
    const engine = new MockEngine(storage, fixedClock)
    const before = engine.getSnapshot()
    storage.setItem = () => {
      throw new Error('storage quota')
    }
    expect(() => engine.publishEvent({ eventType: eventTypes.ec, data: sample(eventTypes.ec) })).toThrow(
      'storage quota'
    )
    expect(engine.getSnapshot()).toBe(before)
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
  it('issues API keys only for passive sources', () => {
    const { engine } = setup()
    const { sources } = engine.getSnapshot()
    expect(sourcePlugins.feishu_ws.mode).toBe('active')
    expect(sourcePlugins.feishu_ws.endpoint).toBeUndefined()
    expect(sources.find((s) => s.code === 'ec-core')?.apiKeyPrefix).toMatch(/^hrmc_src_/)
    expect(sources.find((s) => s.code === 'agent-aira')?.apiKeyPrefix).toMatch(/^hrmc_src_/)
    expect(sources.find((s) => s.code === 'feishu-hr')?.apiKeyPrefix).toBeUndefined()
    expect(() => engine.rotateKey('feishu-hr', 'source')).toThrow(
      expect.objectContaining({ code: 'INVALID_PLUGIN' })
    )
  })
  it.each([
    { plugin: 'http_push', path: '/api/v1/events/publish', authHint: 'Authorization: Bearer <API Key>', config: {} },
    { plugin: 'mcp', path: '/mcp', authHint: 'Authorization: Bearer <API Key>（Streamable HTTP）', config: undefined },
  ] as const)('exposes a fixed endpoint and saves empty config for $plugin', ({ plugin, path, authHint, config }) => {
    const { engine, storage } = setup()
    const descriptor = sourcePlugins[plugin]
    expect(descriptor.mode).toBe('passive')
    expect(descriptor.configSchema.properties).toStrictEqual({})
    expect(descriptor.endpoint).toStrictEqual({ method: 'POST', path, authHint })
    const seeded = engine.getSnapshot().sources.find((s) => s.pluginType === plugin)!
    expect(seeded.config).toStrictEqual({})

    const input: EventSource = {
      id: '',
      code: 'new-source',
      name: '新事件源',
      sourceKind: seeded.sourceKind,
      pluginType: plugin,
      status: 'ENABLED',
      config: config as JsonObject,
    }
    const key = engine.saveSource(input)
    expect(key).toMatch(/^hrmc_src_/)
    const saved = new MockEngine(storage, fixedClock).getSnapshot().sources.find((s) => s.code === input.code)!
    expect(saved.config).toStrictEqual({})
    expect(saved.apiKeyPrefix).toBe(key?.slice(0, 15))
    expect(engine.saveSource(saved)).toBeUndefined()
    expect(() => engine.saveSource({ ...saved, config: { path: '/custom' } })).toThrow(
      expect.objectContaining({ code: 'INVALID_CONFIG' })
    )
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
  it('supports custom Chinese business-domain tags on event definitions and MCP catalog filtering', () => {
    const { engine } = setup()
    engine.saveDefinition({
      eventType: 'hr.performance.review.started',
      name: '绩效考核启动',
      sourceCode: 'ec-core',
      category: '  绩效考核  ',
      validationMode: 'STRICT',
      description: '季度绩效考核周期开始时触发。',
    })
    const created = engine.getSnapshot().definitions.find((d) => d.eventType === 'hr.performance.review.started')
    expect(created?.category).toBe('绩效考核')
    expect(created?.retentionDays).toBe(7)
    expect(engine.callTool('agent-it', 'list_event_catalog', { category: '绩效考核' })).toHaveLength(1)
    expect(() =>
      engine.saveDefinition({
        eventType: 'hr.performance.review.created',
        name: '空业务域测试',
        sourceCode: 'ec-core',
        category: '   ',
        validationMode: 'STRICT',
        description: '验证空白业务域被拒绝。',
      })
    ).toThrow(expect.objectContaining({ code: 'INVALID_CATEGORY' }))
  })
  it('rejects invalid names when creating event definitions', () => {
    const { engine } = setup()
    const { definitions } = engine.getSnapshot()
    for (const eventType of ['hr.created', 'a.b.c.d.e', 'hr.payRoll.created', 'hr.pay-roll.created']) {
      expect(() => engine.saveDefinition({ ...definitions[0], eventType }))
        .toThrow(expect.objectContaining({ code: 'INVALID_EVENT_TYPE' }))
    }
    expect(engine.getSnapshot().definitions).toEqual(definitions)
  })
  it('backfills missing retention in stored definitions and enforces the bounds when saving definitions', () => {
    const { engine, storage } = setup()
    const state = engine.getSnapshot()
    const definitions = state.definitions.map(({ retentionDays, ...old }) => old)
    storage.setItem(STORAGE_KEY, JSON.stringify({ ...state, definitions }))
    const restored = new MockEngine(storage, fixedClock)
    expect(restored.getSnapshot().definitions).toEqual(state.definitions)
    expect(restored.getSnapshot().instances).toEqual(state.instances)
    const input = definitions[0]
    const saved = () => restored.getSnapshot().definitions.find(d => d.eventType === input.eventType)!
    restored.saveDefinition({ ...input, retentionDays: 30 })
    restored.saveDefinition({ ...input, name: '新名称' })
    expect(saved().retentionDays).toBe(30)
    for (const retentionDays of [0, -2, 1.5, 36501])
      expect(() => restored.saveDefinition({ ...input, retentionDays })).toThrow(expect.objectContaining({ code: 'INVALID_RETENTION' }))
    expect(saved().retentionDays).toBe(30)
  })
  it('prunes deliveries and detaches newer children and replays using the latest retention period', () => {
    const day = 86_400_000
    let now = fixedClock()
    const { engine, storage, sample } = setup(() => now)
    const def = engine.getSnapshot().definitions.find(d => d.eventType === eventTypes.ec)!
    const root = engine.publishEvent({ eventType: def.eventType, data: sample(def.eventType) })
    now += 3 * day
    expect(engine.purgeExpired()).toBe(0)
    const child = engine.publishEvent({ eventType: eventTypes.followup, data: sample(eventTypes.followup), parentId: root.eventId })
    const [replay] = engine.replay([root.eventId])
    expect(engine.getTrace(child.eventId).instances.find(e => e.id === child.eventId)?.parentId).toBe(root.eventId)
    expect(engine.getTrace(replay.eventId).instances[0].replayedFromEventId).toBe(root.eventId)
    expect(engine.getTrace(root.eventId).deliveries.some(d => d.eventId === root.eventId && d.attempts.length)).toBe(true)

    engine.saveDefinition({ ...def, retentionDays: 1 })
    const { instances, deliveries } = engine.getSnapshot()
    expect(instances.some(e => e.id === root.eventId)).toBe(false)
    expect(deliveries.some(d => d.eventId === root.eventId)).toBe(false)
    expect(instances.find(e => e.id === child.eventId)).toMatchObject({ parentId: undefined, traceId: root.traceId })
    expect(instances.find(e => e.id === replay.eventId)).toMatchObject({ replayedFromEventId: undefined, isReplay: true })
    expect(deliveries.find(d => d.eventId === child.eventId)?.deliveredPayloadSnapshot?.parentid).toBe(root.eventId)

    now += day - 1
    expect(engine.purgeExpired()).toBe(0)
    now++
    expect(engine.purgeExpired()).toBe(1)
    expect(engine.getSnapshot().deliveries.some(d => d.eventId === replay.eventId)).toBe(false)
    expect(engine.purgeExpired()).toBe(0)
    now += 7 * day
    expect(new MockEngine(storage, () => now).getSnapshot().instances).toEqual([])
    engine.refresh()
    expect(engine.getSnapshot().deliveries).toEqual([])
  })
  it('applies an extended retention period before pruning and expires events on publish and refresh', () => {
    const day = 86_400_000
    let now = fixedClock()
    const { engine, sample } = setup(() => now)
    const def = engine.getSnapshot().definitions.find(d => d.eventType === eventTypes.ec)!
    const input = { eventType: def.eventType, data: sample(def.eventType) }
    const first = engine.publishEvent(input)
    now += 8 * day
    engine.saveDefinition({ ...def, retentionDays: 9 })
    expect(engine.getTrace(first.eventId).instances[0].id).toBe(first.eventId)
    now += day
    const second = engine.publishEvent(input)
    expect(engine.getSnapshot().instances.map(e => e.id)).toEqual([second.eventId])
    now += 9 * day
    engine.refresh()
    expect(engine.getSnapshot().instances).toEqual([])
    expect(engine.getSnapshot().deliveries).toEqual([])
  })
})
