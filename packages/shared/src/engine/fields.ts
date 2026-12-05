import type { Schema, SchemaVersion } from '../types'

export function fieldSemantics(schema: Schema): SchemaVersion['fieldSemantics'] {
  const result: SchemaVersion['fieldSemantics'] = {}
  function visit(node: Schema, prefix: string) {
    for (const [key, field] of Object.entries(node.properties ?? {})) {
      const path = prefix + key
      result[path] = { pii: !!field['x-pii'], description: field.description }
      if (field.items) visit(field.items, path + '[].')
      else visit(field, path + '.')
    }
  }
  visit(schema, '')
  return result
}
