import { describe, expect, it } from 'vitest'
import { evaluateFilter, guardLineage, sinkPlugins, validatePayload, type EventInstance, type Schema } from '../index'

const schema: Schema = {
  type: 'object',
  required: ['date'],
  properties: { date: { type: 'string', format: 'date' } },
}
describe('event contracts', () => {
  it('checks formats and distinguishes STRICT, WARN and NONE', () => {
    expect(validatePayload(schema, { date: '2026-12-05' }, 'STRICT').status).toBe('VALID')
    expect(validatePayload(schema, { date: 'bad' }, 'STRICT')).toMatchObject({
      allowed: false,
      status: 'INVALID',
      errors: [{ path: '/date', keyword: 'format' }],
    })
    expect(validatePayload(schema, {}, 'WARN')).toMatchObject({
      allowed: true,
      status: 'WARNED',
      errors: [{ keyword: 'required' }],
    })
    expect(validatePayload(schema, {}, 'NONE')).toMatchObject({ allowed: true, status: 'SKIPPED', errors: [] })
  })
  it('uses the 2020-12 validator when requested', () => {
    expect(
      validatePayload(
        {
          $schema: 'https://json-schema.org/draft/2020-12/schema',
          type: 'array',
          prefixItems: [{ type: 'boolean' }],
          maxItems: 1,
        },
        ['x'],
        'STRICT'
      ).allowed
    ).toBe(false)
  })
})
describe('safe CEL subset', () => {
  const data = { milestone: 'DAY_1', item: { count: 2 }, active: true }
  it.each([
    ['', true],
    ["data.milestone == 'DAY_1'", true],
    ["data.milestone == 'DAY_30'", false],
    ['data.item.count >= 2 && !(data.active == false)', true],
    ['true || false && false', true],
    ['false && data.missing == 1', false],
    ['(false || true) && 2 < 1', false],
  ])('%s', (expr, match) => expect(evaluateFilter(expr as string, data)).toBe(match))
  it.each([
    'data.milestone ==',
    'globalThis',
    'data.constructor',
    'data.__proto__',
    'data.active()',
    '1; true',
    'true || (',
    'data.active = true',
    'data.missing == 1',
    '1',
  ])('rejects %s', (expr) => {
    expect(() => evaluateFilter(expr, data)).toThrow(/CEL/)
  })
})
describe('subscription sink registry', () => {
  it('exposes only HTTP Webhook and validates an optional timeout', () => {
    expect(Object.keys(sinkPlugins)).toEqual(['webhook'])
    const config = { url: 'https://agent.example.test/events', method: 'POST' }
    const schema = sinkPlugins.webhook.configSchema
    expect(validatePayload(schema, config, 'STRICT').allowed).toBe(true)
    expect(validatePayload(schema, { ...config, timeout: 2500 }, 'STRICT').allowed).toBe(true)
    expect(validatePayload(schema, { ...config, timeout: 99 }, 'STRICT').allowed).toBe(false)
  })
})
describe('causal guard', () => {
  const root = {
    id: 'root',
    eventType: 'ec.reminder',
    sourceCode: 'ec',
    correlationId: 'chain',
    hopCount: 0,
  } as EventInstance
  const child = {
    ...root,
    id: 'child',
    eventType: 'aira.risk',
    sourceCode: 'aira',
    causationId: 'root',
    hopCount: 1,
  }
  const next = { eventType: 'care.done', sourceCode: 'care', causationId: 'child', maxHops: 2 }
  it('inherits correlation and increments hop count', () =>
    expect(guardLineage([root, child], next, () => 'new')).toEqual({ correlationId: 'chain', hopCount: 2 }))
  it('rejects overflow, repeated ancestor, unknown parent and mismatched correlation', () => {
    for (const [change, code] of [
      [{ maxHops: 1 }, 'LOOP_DETECTED'],
      [{ eventType: 'ec.reminder', sourceCode: 'ec' }, 'LOOP_DETECTED'],
      [{ causationId: 'absent' }, 'PARENT_NOT_FOUND'],
      [{ correlationId: 'other' }, 'INVALID_LINEAGE'],
    ] as const) {
      expect(() => guardLineage([root, child], { ...next, ...change }, () => 'new')).toThrow(
        expect.objectContaining({ code })
      )
    }
  })
})
