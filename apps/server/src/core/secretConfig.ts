import { isDeepStrictEqual } from 'node:util'
import { isObject, type Json, type JsonObject } from '@hrmc/shared'
import { decrypt, encrypt } from './crypto'

export const mask = '••••••••'
const privateName = /secret|password|token|authorization|api.?key|header/i

function merge(base: JsonObject, changes: JsonObject): JsonObject {
  const result = { ...base }
  for (const [key, value] of Object.entries(changes)) {
    if (value === mask || ['__proto__', 'constructor', 'prototype'].includes(key)) continue
    const previous = base[key]
    result[key] = isObject(value) ? merge(isObject(previous) ? previous : {}, value) : value
  }
  return result
}
function containsSecret(value: Json): boolean {
  if (Array.isArray(value)) return value.some(containsSecret)
  return isObject(value) && Object.entries(value).some(([name, item]) => privateName.test(name) || containsSecret(item))
}
function split(obj: JsonObject, privateGroup = false) {
  const publicFields: JsonObject = {}
  const secrets: JsonObject = {}
  for (const [name, value] of Object.entries(obj)) {
    const sensitive = privateGroup || privateName.test(name)
    if (isObject(value)) {
      const nested = split(value, sensitive)
      publicFields[name] = nested.publicFields
      if (Object.keys(nested.secrets).length) secrets[name] = nested.secrets
    } else if (sensitive || (Array.isArray(value) && containsSecret(value))) {
      publicFields[name] = mask
      secrets[name] = value
    } else {
      publicFields[name] = value
    }
  }
  return { publicFields, secrets }
}
export function readConfig(fields: JsonObject, ciphertext: string | null, key: string) {
  return ciphertext ? merge(fields, JSON.parse(decrypt(ciphertext, key))) : fields
}
export function updateConfig(fields: JsonObject, ciphertext: string | null, changes: JsonObject, key: string) {
  const oldSecrets: JsonObject = ciphertext ? JSON.parse(decrypt(ciphertext, key)) : {}
  const full = merge(merge(fields, oldSecrets), changes)
  const { publicFields, secrets } = split(full)
  const encrypted = isDeepStrictEqual(secrets, oldSecrets) ? ciphertext : encrypt(JSON.stringify(secrets), key)
  return { full, publicFields, encrypted }
}
