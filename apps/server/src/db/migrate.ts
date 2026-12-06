import { readdir, readFile } from 'node:fs/promises'
import pg from 'pg'
import { loadConfig } from '../config'
import { transaction } from './client'

export async function runMigrations(pool: pg.Pool) {
  const directory = new URL('./migrations/', import.meta.url)
  const names = (await readdir(directory, { withFileTypes: true }))
    .filter(entry => entry.isFile() && entry.name.endsWith('.sql')).map(entry => entry.name).sort()
  await transaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('hrmc-migrations'))")
    await client.query('CREATE TABLE IF NOT EXISTS _schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())')
    const applied = await client.query<{ name: string }>('SELECT name FROM _schema_migrations')
    const installed = new Set(applied.rows.map(row => row.name))
    for (const name of names) {
      if (installed.has(name)) continue
      await client.query(await readFile(new URL(name, directory), 'utf8'))
      await client.query('INSERT INTO _schema_migrations(name) VALUES ($1)', [name])
    }
  })
}

if (import.meta.filename === process.argv[1] && import.meta.filename.endsWith('/migrate.ts')) {
  const pool = new pg.Pool({ connectionString: loadConfig().DATABASE_URL })
  try { await runMigrations(pool) } finally { await pool.end() }
}
