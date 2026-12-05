import { DomainError, isObject, type Json, type JsonObject } from '../types'

// Grammar: literals, own-property paths, parentheses, comparisons and boolean operators.
type Node =
  | { kind: 'literal'; value: Json }
  | { kind: 'path'; keys: string[] }
  | { kind: 'not'; child: Node }
  | { kind: 'binary'; op: string; left: Node; right: Node }
const operators: Record<string, number> = { '||': 1, '&&': 2, '==': 3, '!=': 3, '<': 4, '<=': 4, '>': 4, '>=': 4 }
const forbidden = new Set(['constructor', 'prototype', '__proto__'])
function invalid(message: string): never {
  throw new DomainError('INVALID_FILTER', 'CEL · ' + message)
}
export function parseFilter(expression: string): Node {
  if (!expression.trim()) return { kind: 'literal', value: true }
  if (expression.length > 2000) invalid('表达式过长')
  const lexer =
    /\s+|&&|\|\||==|!=|<=|>=|[.!()<>]|-?(?:0|[1-9]\d*)(?:\.\d+)?|"(?:\\["\\nrt]|[^"\\\n])*"|'(?:\\['\\nrt]|[^'\\\n])*'|[A-Za-z_][\w]*/gy
  const tokens: string[] = []
  let offset = 0
  while (offset < expression.length) {
    const match = lexer.exec(expression)
    if (!match) invalid('无法识别第 ' + (offset + 1) + ' 个字符')
    if (match[0].trim()) tokens.push(match[0])
    offset = lexer.lastIndex
  }
  if (tokens.length > 256) invalid('表达式过于复杂')
  let index = 0
  function atom(): Node {
    const token = tokens[index++]
    if (!token) invalid('缺少操作数')
    if (token === '!') return { kind: 'not', child: atom() }
    if (token === '(') {
      const result = binary(1)
      if (tokens[index++] !== ')') invalid('缺少右括号')
      return result
    }
    if (token.startsWith("'") || token.startsWith('"')) {
      const escapes: Record<string, string> = { n: '\n', r: '\r', t: '\t' }
      return {
        kind: 'literal',
        value: token.slice(1, -1).replace(/\\(.)/g, (_, char: string) => escapes[char] ?? char),
      }
    }
    if (['true', 'false', 'null'].includes(token) || /^-?\d/.test(token))
      return { kind: 'literal', value: JSON.parse(token) as Json }
    if (token !== 'data') invalid('字段路径必须从 data 开始')
    const keys: string[] = []
    while (tokens[index] === '.') {
      index++
      const key = tokens[index++]
      if (!key || !/^[A-Za-z_]\w*$/.test(key) || forbidden.has(key)) invalid('字段名无效')
      keys.push(key)
    }
    return { kind: 'path', keys }
  }
  function binary(minimum: number): Node {
    let left = atom()
    while (Object.hasOwn(operators, tokens[index]) && operators[tokens[index]] >= minimum) {
      const op = tokens[index++]
      left = { kind: 'binary', op, left, right: binary(operators[op] + 1) }
    }
    return left
  }
  const tree = binary(1)
  if (index !== tokens.length) invalid('多余的符号 ' + tokens[index])
  return tree
}
function bool(value: Json): boolean {
  if (typeof value !== 'boolean') invalid('逻辑操作需要布尔值')
  return value
}
function resolve(node: Node, data: JsonObject): Json {
  if (node.kind === 'literal') return node.value
  if (node.kind === 'path') {
    let current: Json = data
    for (const key of node.keys) {
      if (!isObject(current) || !Object.hasOwn(current, key)) invalid('找不到字段 data.' + node.keys.join('.'))
      current = current[key]
    }
    return current
  }
  if (node.kind === 'not') return !bool(resolve(node.child, data))
  const left = resolve(node.left, data)
  if (node.op === '&&') return bool(left) && bool(resolve(node.right, data))
  if (node.op === '||') return bool(left) || bool(resolve(node.right, data))
  const right = resolve(node.right, data)
  if (node.op === '==' || node.op === '!=') {
    if ((left !== null && typeof left === 'object') || (right !== null && typeof right === 'object'))
      invalid('比较值必须为标量')
    return node.op === '==' ? left === right : left !== right
  }
  if (
    !(
      (typeof left === 'string' && typeof right === 'string') ||
      (typeof left === 'number' && typeof right === 'number')
    )
  )
    invalid('比较需要同类型的数字或字符串')
  switch (node.op) {
    case '>':
      return left > right
    case '>=':
      return left >= right
    case '<':
      return left < right
    default:
      return left <= right
  }
}
export function evaluateFilter(expression: string, data: JsonObject): boolean {
  return bool(resolve(parseFilter(expression), data))
}
