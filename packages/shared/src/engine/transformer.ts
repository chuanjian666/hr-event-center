import { DomainError, isObject, type Json, type JsonObject, type TransformRule } from '../types'

interface Branch {
  terminal: boolean
  children: Map<string, Branch>
}
function branch(): Branch {
  return { terminal: false, children: new Map() }
}
function pathTree(paths: string[]) {
  const root = branch()
  for (const path of paths) {
    let node = root
    for (const segment of path.split('.')) {
      const match = /^([\p{L}_][\p{L}\d_-]*)(\[\])?$/u.exec(segment)
      if (!match || ['__proto__', 'prototype', 'constructor'].includes(match[1])) {
        throw new DomainError('INVALID_PATH', '无效字段路径 ' + path)
      }
      const key = match[1]
      const child = node.children.get(key) ?? branch()
      node.children.set(key, child)
      node = child
    }
    node.terminal = true
  }
  return root
}
export function transformPayload(data: JsonObject, rule: TransformRule): JsonObject {
  if (rule.mode === 'NONE') return structuredClone(data)
  const include = rule.mode === 'ALLOWLIST'
  const root = pathTree((include ? rule.includeFields : rule.redactFields) ?? [])
  function walk(value: Json, node: Branch): Json {
    if (node.terminal) return include ? structuredClone(value) : '***'
    if (Array.isArray(value)) return value.map((item) => walk(item, node))
    if (!isObject(value)) return include ? null : '***'
    const output: [string, Json][] = []
    for (const [key, item] of Object.entries(value)) {
      const child = node.children.get(key)
      if (child) output.push([key, walk(item, child)])
      else if (!include) output.push([key, structuredClone(item)])
    }
    return Object.fromEntries(output)
  }
  return walk(data, root) as JsonObject
}
