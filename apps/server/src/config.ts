import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import dotenv from 'dotenv'
import { z } from 'zod'

function findRepoRoot() {
  let dir = dirname(fileURLToPath(import.meta.url))
  for (;;) {
    if (existsSync(join(dir, 'apps/server/package.json'))) return pathToFileURL(dir + '/')
    const parent = dirname(dir)
    if (parent === dir) return new URL('../../../', import.meta.url)
    dir = parent
  }
}
export const repoRoot = findRepoRoot()
dotenv.config({ path: fileURLToPath(new URL('.env', repoRoot)) })

const envSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default('127.0.0.1'),
  PORT: z.coerce.number().int().min(0).max(65535).default(3001),
  RETENTION_CLEANUP_INTERVAL_MS: z.coerce.number().int().min(0).default(3600000),
  ADMIN_TOKEN: z.string().default(''),
  WEBHOOK_ALLOW_PRIVATE_URLS: z.enum(['true', 'false']).default('true'),
  SERVE_STATIC: z.enum(['true', 'false']).default('true'),
  ENCRYPTION_KEY: z.string().regex(/^[a-f\d]{64}$/i),
})

export function loadConfig(env = process.env) {
  let key = env.ENCRYPTION_KEY
  if (!key && env.NODE_ENV !== 'production') {
    console.warn('ENCRYPTION_KEY unset. Using the local development key.')
    key = Buffer.from('hrmc-local-development-only-key!').toString('hex')
  }
  return envSchema.parse({ ...env, ENCRYPTION_KEY: key })
}
export type Config = ReturnType<typeof loadConfig>
