import type { JsonObject, Schema, SinkPlugin, SourcePlugin } from './types'

export interface PluginDescriptor {
  name: string
  configSchema: Schema
}
export interface SourceEndpoint {
  readonly method: 'POST'
  readonly path: string
  readonly authHint: string
}
export interface SourcePluginDescriptor extends PluginDescriptor {
  /** active: 事件中心主动建连；passive: 上游主动推送到事件中心（需签发 API Key） */
  mode: 'active' | 'passive'
  /** passive 插件由事件中心固定暴露的接入端点（只读展示，不作为用户可编辑配置） */
  readonly endpoint?: SourceEndpoint
}
export function object(properties: Record<string, Schema>, required = Object.keys(properties)): Schema {
  return { type: 'object', properties, required, additionalProperties: false }
}
const text = (title: string, extra: Partial<Schema> = {}): Schema => ({
  type: 'string',
  title,
  minLength: 1,
  ...extra,
})
const tags = (title: string): Schema => ({
  type: 'array',
  title,
  minItems: 1,
  items: { type: 'string', minLength: 1 },
})
export const sourcePlugins: Record<SourcePlugin, SourcePluginDescriptor> = {
  http_push: {
    name: 'HTTP Push',
    mode: 'passive',
    endpoint: { method: 'POST', path: '/api/v1/events/publish', authHint: 'Authorization: Bearer <API Key>' },
    configSchema: object({}),
  },
  feishu_ws: {
    name: '飞书长连接',
    mode: 'active',
    configSchema: object({
      appId: text('应用 ID'),
      appSecret: text('App Secret', { format: 'password' }),
      subscribeEvents: tags('订阅事件'),
    }),
  },
  mcp: {
    name: 'MCP Server',
    mode: 'passive',
    endpoint: { method: 'POST', path: '/mcp', authHint: 'Authorization: Bearer <API Key>（Streamable HTTP）' },
    configSchema: object({}),
  },
}
export const sinkPlugins: Record<SinkPlugin, PluginDescriptor> = {
  webhook: {
    name: 'HTTP Webhook',
    configSchema: object(
      {
        url: text('接收地址', { format: 'uri' }),
        method: text('请求方法', { enum: ['POST', 'PUT'], default: 'POST' }),
        timeout: { type: 'number', title: '请求超时（毫秒）', minimum: 100, default: 8000 },
      },
      ['url', 'method']
    ),
  },
}
export function configDefaults(schema: Schema): JsonObject {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {})
      .filter(([, field]) => field.default !== undefined)
      .map(([key, field]) => [key, field.default!])
  )
}
