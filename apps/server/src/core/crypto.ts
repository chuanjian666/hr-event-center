import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const newKey = (prefix: 'hrmc_src_' | 'hrmc_mcp_' | 'sig_') => prefix + randomBytes(32).toString('base64url')
export const hashKey = (key: string) => createHash('sha256').update(key).digest('hex')
export function verifyKey(key: string, hash: string) {
  if (!/^[0-9a-f]{64}$/i.test(hash)) return false
  const expected = Buffer.from(hash, 'hex')
  const actual = Buffer.from(hashKey(key), 'hex')
  return expected.length === actual.length && timingSafeEqual(expected, actual)
}
export function encrypt(plaintext: string, key: string) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return [iv, cipher.getAuthTag(), ciphertext].map(b => b.toString('base64')).join('.')
}
export function decrypt(value: string, key: string) {
  const [iv, tag, ciphertext] = value.split('.').map(b => Buffer.from(b, 'base64'))
  const cipher = createDecipheriv('aes-256-gcm', Buffer.from(key, 'hex'), iv)
  cipher.setAuthTag(tag)
  return Buffer.concat([cipher.update(ciphertext), cipher.final()]).toString('utf8')
}
export function signWebhook(secret: string, timestamp: string, rawBody: string) {
  return 'v1=' + createHmac('sha256', secret).update(timestamp + '.' + rawBody).digest('hex')
}
