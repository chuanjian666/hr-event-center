import pg from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import type PgBoss from 'pg-boss'
import type { Config } from '../config'

export const database = (pool: pg.Pool | pg.PoolClient) => drizzle(pool)
export type Db = ReturnType<typeof database>
export interface Services {
  pool: pg.Pool
  db: Db
  boss: PgBoss
  config: Config
}
export async function transaction<T>(pool: pg.Pool, action: (client: pg.PoolClient) => Promise<T>, readOnly = false): Promise<T> {
  const client = await pool.connect()
  try {
    await client.query(readOnly ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN')
    const result = await action(client)
    await client.query('COMMIT')
    return result
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}
