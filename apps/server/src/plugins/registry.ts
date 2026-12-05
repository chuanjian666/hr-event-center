import type { JsonObject, Schema, PublishRequest, SourceEndpoint } from '@hrmc/shared'
import { fail } from '../core/errors'
import { httpPush } from './sources/httpPush'
import { mcpSource } from './sources/mcp'
import { webhook } from './sinks/webhook'

interface Plugin {
  readonly type: string
  readonly displayName: string
  getConfigSchema(): Schema
}
export interface EventSourcePlugin extends Plugin {
  readonly mode: 'active' | 'passive'
  readonly endpoint?: SourceEndpoint
  start?(sourceId: string, config: JsonObject, emit: (input: PublishRequest) => Promise<void>): Promise<void>
  stop?(sourceId: string): Promise<void>
}
export interface DeliveryPayload {
  id: string
  snapshot: JsonObject
  attempt: number
  signingSecret: string
  timeoutMs: number
  allowPrivate: boolean
}
export interface DeliveryResult {
  status: number | null
  responseBody: string
  error: string | null
  retryable: boolean
}
export interface EventSinkPlugin extends Plugin {
  validateConfig(config: JsonObject): void
  deliver(payload: DeliveryPayload, config: JsonObject): Promise<DeliveryResult>
}

export function describePlugin(plugin: Plugin) {
  return { type: plugin.type, name: plugin.displayName, displayName: plugin.displayName, configSchema: plugin.getConfigSchema() }
}
class Registry<T extends Plugin> {
  private entries = new Map<string, T>()
  register(plugin: T) { this.entries.set(plugin.type, plugin) }
  list() { return [...this.entries.values()] }
  get(type: string) { return this.entries.get(type) ?? fail('PLUGIN_NOT_SUPPORTED', '不支持的插件类型 ' + type) }
}
export const sources = new Registry<EventSourcePlugin>()
export const sinks = new Registry<EventSinkPlugin>()
sources.register(httpPush)
sources.register(mcpSource)
sinks.register(webhook)
