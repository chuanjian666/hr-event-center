import Ajv, { type ValidateFunction } from 'ajv'
import Ajv2020 from 'ajv/dist/2020'
import addFormats from 'ajv-formats'
import type { Schema, ValidationMode, ValidationResult } from '../types'
import { DomainError } from '../types'

function configure<T extends Ajv | Ajv2020>(engine: T): T {
  addFormats(engine)
  engine.addKeyword({ keyword: 'x-pii', schemaType: 'boolean' })
  for (const format of ['password', 'secret']) engine.addFormat(format, true)
  return engine
}
const options = { allErrors: true, addUsedSchema: false, ownProperties: true, strict: false }
const draft7 = configure(new Ajv(options))
const draft2020 = configure(new Ajv2020(options))

// Entity snapshots are immutable copies. Cache by content so a state transaction does
// not recompile an identical schema or retain every historical object in Ajv.
const compiled = new Map<string, ValidateFunction>()
export function compileSchema(schema: Schema): ValidateFunction {
  const key = JSON.stringify(schema)
  const hit = compiled.get(key)
  if (hit) return hit
  try {
    const engine = String(schema.$schema).includes('2020-12') ? draft2020 : draft7
    const validate = engine.compile(schema)
    engine.removeSchema(schema)
    if (compiled.size >= 128) compiled.delete(compiled.keys().next().value!)
    compiled.set(key, validate)
    return validate
  } catch (error) {
    throw new DomainError('INVALID_SCHEMA', 'Schema 定义无效 · ' + (error as Error).message)
  }
}
export function validatePayload(schema: Schema, data: unknown, mode: ValidationMode): ValidationResult {
  if (mode === 'NONE') return { status: 'SKIPPED', allowed: true, errors: [] }
  const validate = compileSchema(schema)
  if (validate(data)) return { status: 'VALID', allowed: true, errors: [] }
  const errors = (validate.errors ?? []).map((issue) => ({
    path: issue.instancePath || '/',
    keyword: issue.keyword,
    message: issue.message ?? issue.keyword,
  }))
  return { status: mode === 'WARN' ? 'WARNED' : 'INVALID', allowed: mode === 'WARN', errors }
}
