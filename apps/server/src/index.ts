import { buildApp } from './app'
import { loadConfig } from './config'

export { buildApp }
export { runMigrations } from './db/migrate'

if (import.meta.filename === process.argv[1]) {
  const config = loadConfig()
  const app = await buildApp({ config })
  try {
    const address = await app.listen({ port: config.PORT, host: config.HOST })
    console.log('HR Event Center listening at ' + address)
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { void app.close() })
  } catch (error) {
    await app.close()
    throw error
  }
}
