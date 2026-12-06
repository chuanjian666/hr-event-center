import { describe, expect, it } from 'vitest'
import {
  assertValidEventType,
  compileSchema,
  DomainError,
  EVENT_TYPE_HINT,
  evaluateFilter,
  guardLineage,
  inferSchemaFromJson,
  isValidEventType,
  sinkPlugins,
  validatePayload,
  type EventInstance,
  type InferSchemaOptions,
  type Schema,
} from '../index'

describe('event naming', () => {
  const atLimit = 'hr.' + 'a'.repeat(117) + '.created'
  it.each(['hr.employee.created', 'hr.onboarding.milestone.reached', 'hr.probation_v2.followup_1.created', atLimit])(
    'accepts %s unchanged', (value) => {
      expect(isValidEventType(value)).toBe(true)
      expect(assertValidEventType(value)).toBe(value)
    }
  )
  it.each([
    'hr.created', 'a.b.c.d.e', 'hr.Onboarding.milestone.reached', 'hr.onBoarding.milestone.reached',
    'hr.on-boarding.milestone.reached', 'hr.1st.milestone.reached', ' hr.employee.created',
    'hr.employee.created ', 'hr..employee.created', atLimit + 'a',
  ])('rejects %s', (value) => {
    expect(isValidEventType(value)).toBe(false)
    expect(() => assertValidEventType(value)).toThrow(expect.objectContaining({ code: 'INVALID_EVENT_TYPE', message: EVENT_TYPE_HINT }))
  })
})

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
describe('JSON schema inference', () => {
  function infer(sample: unknown, options?: InferSchemaOptions) {
    const result = inferSchemaFromJson(sample, options)
    expect(compileSchema(result)).toBeTypeOf('function')
    expect(validatePayload(result, sample, 'STRICT').allowed).toBe(true)
    return result
  }

  it('infers JSON types and only requires observed properties', () => {
    const sample = {
      name: '2026-12-05',
      count: 2,
      active: false,
      value: null,
      员工: { id: 'A1' },
      tags: ['a', 'b'],
      amounts: [1, 2.5],
      flags: [true, false],
      empty: [],
      mixed: ['a', 1],
      unknown: [null, null],
      settings: {},
    }
    expect(infer(sample)).toEqual({
      type: 'object',
      required: Object.keys(sample),
      properties: {
        name: { type: 'string' },
        count: { type: 'number' },
        active: { type: 'boolean' },
        value: {},
        员工: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        tags: { type: 'array', items: { type: 'string' } },
        amounts: { type: 'array', items: { type: 'number' } },
        flags: { type: 'array', items: { type: 'boolean' } },
        empty: { type: 'array', items: { type: 'object', properties: {} } },
        mixed: { type: 'array', items: {} },
        unknown: { type: 'array', items: {} },
        settings: { type: 'object', properties: {} },
      },
    })
  })

  it('combines observations across nested arrays and objects', () => {
    const result = infer({
      rows: [
        { id: 1, team: { a: 'x' }, slots: [], value: 1, level: false },
        { id: 2, team: { a: 'y', b: 3 }, slots: [[{ x: 1 }]], value: 'a', level: null, note: 'new' },
        { id: 3, team: {}, slots: [[{ y: 2 }, { x: 3, y: 4 }]], value: true, level: true },
      ],
    })
    expect(result.properties?.rows.items).toEqual({
      type: 'object',
      required: ['id', 'team', 'slots', 'value', 'level'],
      properties: {
        id: { type: 'number' },
        team: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'number' } } },
        slots: {
          type: 'array',
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: { x: { type: 'number' }, y: { type: 'number' } },
            },
          },
        },
        value: {},
        level: {},
        note: { type: 'string' },
      },
    })
    expect(infer({ rows: [[], [2], ['x']] }).properties?.rows.items).toEqual({ type: 'array', items: {} })
  })

  it('replaces the field set and carries forward metadata that fits every observation', () => {
    const existing: Schema = {
      type: 'object',
      required: ['old'],
      properties: {
        old: { type: 'number' },
        rows: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              date: { type: 'string', format: 'date', description: '入职日期' },
              role: { type: 'string', enum: ['HR', 'IT'] },
              status: { type: 'string', description: '处理状态', enum: ['open'] },
              email: { type: 'string', format: 'email' },
            },
          },
        },
      },
    }
    const result = infer(
      {
        rows: [
          { date: '2026-12-05', role: 'HR', status: 'open', email: 'a@example.org' },
          { date: '2026-12-06', role: 'IT', status: 'closed', email: 'unknown' },
        ],
      },
      { existing }
    )
    expect(Object.keys(result.properties!)).toEqual(['rows'])
    expect(result.properties?.rows.items?.properties).toEqual({
      date: { type: 'string', format: 'date', description: '入职日期' },
      role: { type: 'string', enum: ['HR', 'IT'] },
      status: { type: 'string', description: '处理状态' },
      email: { type: 'string' },
    })
  })

  it('merges optional fields recursively and preserves existing constraints and payloads', () => {
    const existing: Schema = {
      type: 'object',
      required: ['rows'],
      properties: {
        old: { type: 'boolean' },
        rows: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['role'],
            properties: {
              role: { type: 'string', enum: ['HR'], description: '角色' },
            },
          },
        },
        flexible: { type: 'array' },
      },
    }
    const before = structuredClone(existing)
    const result = infer(
      {
        rows: [{ role: 'HR', team: { id: 1 } }],
        flexible: [{ id: 2 }],
        active: true,
      },
      { mode: 'merge', existing }
    )
    expect(existing).toEqual(before)
    expect(result.required).toEqual(['rows'])
    expect(result.properties?.old).toEqual({ type: 'boolean' })
    expect(result.properties?.active).toEqual({ type: 'boolean' })
    expect(result.properties?.rows).toEqual({
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        required: ['role'],
        properties: {
          role: { type: 'string', enum: ['HR'], description: '角色' },
          team: { type: 'object', properties: { id: { type: 'number' } } },
        },
      },
    })
    expect(validatePayload(result, { rows: [{ role: 'HR' }], flexible: [5] }, 'STRICT').allowed).toBe(true)
    expect(inferSchemaFromJson({ rows: 1, old: null }, { mode: 'merge', existing })).toEqual(existing)
  })

  it('uses replacement when there is no existing object schema to merge', () => {
    for (const existing of [undefined, { type: 'string' }]) {
      expect(infer({ id: 1 }, { mode: 'merge', existing })).toEqual({
        type: 'object',
        required: ['id'],
        properties: { id: { type: 'number' } },
      })
    }
  })

  it('rejects non-object roots', () => {
    for (const sample of [[], 'text', 0, false, null, undefined, new Date(), new Map()]) {
      expect(() => inferSchemaFromJson(sample)).toThrow(
        expect.objectContaining({ code: 'INVALID_JSON_SAMPLE', message: '请粘贴 JSON 对象文本' })
      )
    }
  })

  it.each(['', '__proto__', 'prototype', 'constructor', 'a.b', 'a[]', 'a[', 'a]'])(
    'rejects the key "%s" even inside a mixed array',
    (key) => {
      const sample = { mixed: [null, [{ [key]: 1 }]] }
      expect(() => inferSchemaFromJson(sample)).toThrow(DomainError)
      expect(() => inferSchemaFromJson(sample)).toThrow(
        expect.objectContaining({ code: 'INVALID_FIELD_NAME' })
      )
    }
  )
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
    eventType: 'hr.onboarding.milestone.reached',
    sourceCode: 'ec',
    traceId: 'chain',
    hopCount: 0,
  } as EventInstance
  const child = {
    ...root,
    id: 'child',
    eventType: 'hr.probation.risk.detected',
    sourceCode: 'aira',
    parentId: 'root',
    hopCount: 1,
  }
  const next = { eventType: 'hr.care.followup.completed', sourceCode: 'care', parentId: 'child', maxHops: 2 }
  it('inherits traceId and increments hop count', () =>
    expect(guardLineage([root, child], next, () => 'new')).toEqual({ traceId: 'chain', hopCount: 2 }))
  it('rejects overflow, repeated ancestor, unknown parent and mismatched traceId', () => {
    for (const [change, code] of [
      [{ maxHops: 1 }, 'LOOP_DETECTED'],
      [{ eventType: 'hr.onboarding.milestone.reached', sourceCode: 'ec' }, 'LOOP_DETECTED'],
      [{ parentId: 'absent' }, 'PARENT_NOT_FOUND'],
      [{ traceId: 'other' }, 'INVALID_LINEAGE'],
    ] as const) {
      expect(() => guardLineage([root, child], { ...next, ...change }, () => 'new')).toThrow(
        expect.objectContaining({ code })
      )
    }
  })
})
