import { describe, expect, it } from 'vitest'
import {
  evaluateFilter,
  guardLineage,
  transformPayload,
  validatePayload,
  type EventInstance,
  type Schema,
} from '../index'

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
describe('outbound field rules', () => {
  const data = {
    employees: [
      { name: '林悦', email: 'a@example.test', hrbpId: 'BP1', meta: { dept: 'IT', floor: 2 } },
      { name: '宋一', email: 'b@example.test', hrbpId: 'BP2', meta: { dept: 'HR', floor: 3 } },
    ],
    tag: 'new',
  }
  it('merges allowlisted array fields without disclosing their siblings', () => {
    expect(
      transformPayload(data, { mode: 'ALLOWLIST', includeFields: ['employees[].name', 'employees[].meta.dept'] })
    ).toEqual({
      employees: [
        { name: '林悦', meta: { dept: 'IT' } },
        { name: '宋一', meta: { dept: 'HR' } },
      ],
    })
    expect(transformPayload(data, { mode: 'ALLOWLIST', includeFields: [] })).toEqual({})
  })
  it('redacts all matching items while preserving the input', () => {
    const result = transformPayload(data, {
      mode: 'REDACT',
      redactFields: ['employees[].email', 'employees[].hrbpId'],
    })
    expect(result).toEqual({
      ...data,
      employees: data.employees.map((item) => ({ ...item, email: '***', hrbpId: '***' })),
    })
    expect(data.employees[0].hrbpId).toBe('BP1')
    expect(() => transformPayload(data, { mode: 'ALLOWLIST', includeFields: ['__proto__.x'] })).toThrow()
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
    for (const change of [
      { maxHops: 1 },
      { eventType: 'ec.reminder', sourceCode: 'ec' },
      { causationId: 'absent' },
      { correlationId: 'other' },
    ]) {
      expect(() => guardLineage([root, child], { ...next, ...change }, () => 'new')).toThrow()
    }
  })
})
