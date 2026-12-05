import { randomBytes } from 'node:crypto'

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export function id(prefix: 'evt' | 'dlv' | 'trace' | 'req') {
  let time = Date.now()
  let encoded = ''
  for (let i = 0; i < 10; i++) {
    encoded = alphabet[time % 32] + encoded
    time = Math.floor(time / 32)
  }
  return prefix + '_' + encoded + Array.from(randomBytes(16), byte => alphabet[byte & 31]).join('')
}
