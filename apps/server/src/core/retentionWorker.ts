import type pg from 'pg'
import { transaction, type Services } from '../db/client'

export async function purgeExpiredEvents(
  pool: pg.Pool,
  { now = new Date(), batchSize = 500 }: { now?: Date; batchSize?: number } = {},
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError('batchSize must be a positive integer')
  return transaction(pool, async client => {
    const lock = await client.query<{ acquired: boolean }>("SELECT pg_try_advisory_xact_lock(hashtext('hrmc-retention-cleanup')) AS acquired")
    if (!lock.rows[0].acquired) return 0
    // Keep retention days exactly 24 hours even across daylight-saving transitions.
    await client.query("SET LOCAL TIME ZONE 'UTC'")
    let total = 0
    for (;;) {
      const result = await client.query(`
        WITH expired AS (
          SELECT ei.id FROM event_instances ei
          JOIN event_definitions ed ON ed.id = ei.event_id
          WHERE ei.received_at <= $1::timestamptz - make_interval(days => ed.retention_days)
          ORDER BY ei.received_at ASC LIMIT $2
        )
        DELETE FROM event_instances WHERE id IN (SELECT id FROM expired)
      `, [now, batchSize])
      const deleted = result.rowCount ?? 0
      total += deleted
      if (deleted < batchSize) return total
    }
  })
}

export function startRetentionCleaner(services: Services) {
  let running: Promise<void> | undefined
  let pending = false
  let stopped = false

  async function clean() {
    do {
      pending = false
      try {
        await purgeExpiredEvents(services.pool)
      } catch (error) {
        if (!stopped) console.error('Retention cleanup failed:', error)
      }
    } while (pending && !stopped)
    running = undefined
  }
  function trigger() {
    if (stopped) return
    if (running) pending = true
    else running = clean()
  }
  const interval = services.config.RETENTION_CLEANUP_INTERVAL_MS
  let timer: NodeJS.Timeout | undefined
  if (interval > 0) {
    // Node reduces timer delays above its signed 32-bit limit to 1 ms.
    const ticksPerRun = Math.ceil(interval / 2_147_483_647)
    let ticks = 0
    timer = setInterval(() => {
      if (++ticks === ticksPerRun) {
        ticks = 0
        trigger()
      }
    }, Math.ceil(interval / ticksPerRun)).unref()
    trigger()
  }
  return {
    trigger,
    async stop() {
      stopped = true
      clearInterval(timer)
      await running
    },
  }
}
