import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import fastifyStatic from '@fastify/static'
import pg from 'pg'
import PgBoss from 'pg-boss'
import { loadConfig, repoRoot, type Config } from './config'
import { database } from './db/client'
import { runMigrations } from './db/migrate'
import { id } from './core/id'
import { failure } from './core/errors'
import { startWorker } from './core/deliveryWorker'
import { startRetentionCleaner } from './core/retentionWorker'
import { ingestRoutes } from './routes/ingest'
import { controlPlaneRoutes } from './routes/controlPlane'
import { mcpRoute } from './mcp/server'

export async function buildApp(options: { config?: Config; pool?: pg.Pool; queueSchema?: string } = {}) {
  const config = options.config ?? loadConfig()
  const pool = options.pool ?? new pg.Pool({ connectionString: config.DATABASE_URL })
  const app = Fastify({ genReqId: () => id('req'), requestIdHeader: false })
  const boss = new PgBoss({ db: { executeSql: (sql, values) => pool.query(sql, values) }, schema: options.queueSchema ?? 'pgboss', schedule: false })
  boss.on('error', err => console.error('pg-boss:', err.message))
  const services = { pool, boss, db: database(pool), config }
  app.addHook('onClose', async () => {
    try { await boss.stop() } finally { if (!options.pool) await pool.end() }
  })
  try {
    await runMigrations(pool)
    await boss.start()
    await startWorker(services)
    const cleaner = startRetentionCleaner(services)
    app.addHook('onClose', cleaner.stop)
    app.setErrorHandler((error, req, reply) => {
      const result = failure(error, req.id)
      if (result.status === 500) req.log.error({ requestId: req.id, name: (error as Error).name }, 'Request failed')
      void reply.code(result.status).send(result.body)
    })
    await app.register(cors, { origin: true })
    app.get('/health', async () => {
      await pool.query('SELECT 1')
      return { status: 'ok', db: 'up', mode: 'http', adminAuthRequired: !!config.ADMIN_TOKEN }
    })
    ingestRoutes(app, services)
    mcpRoute(app, services)
    app.register(async child => controlPlaneRoutes(child, services, cleaner.trigger), { prefix: '/api/v1' })
    const root = fileURLToPath(new URL('apps/web/dist/', repoRoot))
    const serve = config.SERVE_STATIC !== 'false' && existsSync(root + 'index.html')
    if (serve) await app.register(fastifyStatic, { root, wildcard: false })
    app.setNotFoundHandler((req, reply) => {
      if (serve && req.method === 'GET' && !/^\/(?:api|mcp|health)(?:[/?]|$)/.test(req.url)) return reply.sendFile('index.html')
      return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '路径不存在', details: [], requestId: req.id } })
    })
    await app.ready()
    return app
  } catch (error) {
    await app.close()
    throw error
  }
}
