import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { loadConfig } from '../config'
import { transaction } from './client'

export async function runMigrations(pool: pg.Pool) {
  const name = '0001_init.sql'
  const ddl = await readFile(new URL('./migrations/' + name, import.meta.url), 'utf8')
  await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hrmc-migrations'))")
    await client.query('CREATE TABLE IF NOT EXISTS _schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    const applied = await client.query('SELECT 1 FROM _schema_migrations WHERE name = $1', [name])
    if (!applied.rowCount) {
      await client.query(ddl)
      await client.query('INSERT INTO _schema_migrations(name) VALUES ($1)', [name])
    }
  })
}

if (import.meta.filename === process.argv[1] && import.meta.filename.endsWith('/migrate.ts')) {
  const pool = new pg.Pool({ connectionString: loadConfig().DATABASE_URL })
  try { await runMigrations(pool) } finally { await pool.end() }
}
