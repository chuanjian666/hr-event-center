import { expect, it } from 'vitest'
import { decrypt, encrypt, hashKey, signWebhook, verifyKey } from '../core/crypto'
import { id } from '../core/id'

const key = 'a1'.repeat(32)
it('round trips UTF-8 and empty strings with a fresh AES-GCM nonce', () => {
  for (const plain of ['', 'HR 密钥 🔑']) {
    const sealed = encrypt(plain, key)
    expect(decrypt(sealed, key)).toBe(plain)
    expect(encrypt(plain, key)).not.toBe(sealed)
    expect(() => decrypt(sealed, 'b2'.repeat(32))).toThrow()
    const parts = sealed.split('.')
    parts[1] = Buffer.alloc(16).toString('base64')
    expect(() => decrypt(parts.join('.'), key)).toThrow()
  }
})
it('verifies SHA-256 credential digests', () => {
  expect(hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  expect(verifyKey('abc', hashKey('abc'))).toBe(true)
  expect(verifyKey('different', hashKey('abc'))).toBe(false)
  expect(verifyKey('abc', 'truncated')).toBe(false)
})
it('signs the exact timestamp, separator and raw webhook bytes', () => {
  expect(signWebhook('fixture', '1700000000', '{"a":1}')).toBe('v1=303205ecb9d239804ad9ccd9f1d3f218a3668fccd2c2840f3c1c7fa93ad4e5c2')
})
it.each(['evt', 'dlv', 'trace', 'req'] as const)('creates time-prefixed, unique %s ULIDs', prefix => {
  const before = Date.now()
  const ids = Array.from({ length: 32 }, () => id(prefix))
  expect(new Set(ids).size).toBe(32)
  for (const value of ids) {
    expect(value).toMatch(new RegExp('^' + prefix + '_[0-7][0-9A-HJKMNP-TV-Z]{25}$'))
    const timestamp = [...value.split('_')[1].slice(0, 10)].reduce((sum, char) => sum * 32 + '0123456789ABCDEFGHJKMNPQRSTVWXYZ'.indexOf(char), 0)
    expect(timestamp).toBeGreaterThanOrEqual(before)
    expect(timestamp).toBeLessThanOrEqual(Date.now())
  }
})
