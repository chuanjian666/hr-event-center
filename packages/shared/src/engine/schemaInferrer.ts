import { DomainError, isObject, type Json, type JsonObject, type Schema } from '../types'
import { compileSchema } from './schemaValidator'

export type InferMode = 'replace' | 'merge'

export interface InferSchemaOptions {
  mode?: InferMode
  existing?: Schema
}

export function isValidSchemaFieldName(name: string): boolean {
  return name !== '' && !/[.\[\]]/.test(name) && !['__proto__', 'prototype', 'constructor'].includes(name)
}

function checkFieldNames(value: Json) {
  if (Array.isArray(value)) {
    value.forEach(checkFieldNames)
  } else if (isObject(value)) {
    for (const [name, child] of Object.entries(value)) {
      if (!isValidSchemaFieldName(name))
        throw new DomainError('INVALID_FIELD_NAME', '字段名无效 · ' + JSON.stringify(name))
      checkFieldNames(child)
    }
  }
}

function inferObject(objects: JsonObject[], requirePresent: boolean, existing?: Schema): Schema {
  const fields = new Map<string, Json[]>()
  for (const object of objects) {
    for (const [name, value] of Object.entries(object)) {
      const group = fields.get(name)
      if (group) group.push(value)
      else fields.set(name, [value])
    }
  }
  const properties: Record<string, Schema> = {}
  const required: string[] = []
  const previous = existing?.properties ?? {}
  for (const [name, group] of fields) {
    properties[name] = inferValues(
      group,
      requirePresent,
      Object.hasOwn(previous, name) ? previous[name] : undefined
    )
    if (requirePresent && group.length === objects.length) required.push(name)
  }
  return { type: 'object', properties, ...(required.length ? { required } : {}) }
}

function inferValues(values: Json[], requirePresent: boolean, existing?: Schema): Schema {
  let node: Schema = {}
  if (values.every(isObject)) {
    node = inferObject(values, requirePresent, existing)
  } else if (values.every(Array.isArray)) {
    node.type = 'array'
    const elements = values.flat()
    node.items = elements.length
      ? inferValues(elements, requirePresent, existing?.items)
      : { type: 'object', properties: {} }
  } else {
    const type = typeof values[0]
    if (
      (type === 'string' || type === 'number' || type === 'boolean') &&
      values.every((v) => typeof v === type)
    )
      node.type = type
  }

  if (existing?.description !== undefined) node.description = existing.description
  if (node.type && existing?.type === node.type) {
    const choices = existing.enum
    if (choices && values.every((value) => choices.some((choice) => choice === value)))
      node.enum = [...choices]
    if (existing.format) {
      const accepts = compileSchema({ type: node.type, format: existing.format })
      if (values.every((value) => accepts(value))) node.format = existing.format
    }
  }
  return node
}

function addFields(target: Schema, inferred: Schema) {
  if (target.type && target.type !== inferred.type) return
  for (const [name, field] of Object.entries(inferred.properties ?? {})) {
    const properties = (target.properties ??= {})
    if (!Object.hasOwn(properties, name)) properties[name] = field
    else if (isObject(properties[name])) addFields(properties[name], field)
  }
  if (inferred.items && (target.items === undefined || isObject(target.items))) {
    // An unconstrained item can gain optional properties without requiring an object.
    const items = target.items ?? {}
    addFields(items, inferred.items)
    if (Object.keys(items).length) target.items = items
  }
}

function isPlainObject(value: unknown): value is JsonObject {
  if (!isObject(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === null || Object.getPrototypeOf(prototype) === null
}

export function inferSchemaFromJson(
  sample: unknown,
  { mode = 'replace', existing }: InferSchemaOptions = {}
): Schema {
  if (!isPlainObject(sample)) throw new DomainError('INVALID_JSON_SAMPLE', '请粘贴 JSON 对象文本')
  checkFieldNames(sample)
  if (mode === 'merge' && existing?.type === 'object') {
    const next = structuredClone(existing)
    addFields(next, inferValues([sample], false))
    return next
  }
  return inferValues([sample], true, existing)
}
