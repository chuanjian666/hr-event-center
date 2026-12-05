import type { JsonObject, Schema, SinkPlugin, SourcePlugin } from './types'

export interface PluginDescriptor {
  name: string
  configSchema: Schema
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
export const sourcePlugins: Record<SourcePlugin, PluginDescriptor> = {
  http_push: {
    name: 'HTTP Push',
    configSchema: object({ path: text('接入路径', { default: '/api/v1/events/publish' }) }),
  },
  feishu_ws: {
    name: '飞书长连接',
    configSchema: object({
      appId: text('应用 ID'),
      appSecret: text('App Secret', { format: 'password' }),
      subscribeEvents: tags('订阅事件'),
    }),
  },
  kafka_consumer: {
    name: 'Kafka Consumer',
    configSchema: object(
      {
        brokers: tags('Broker 地址'),
        topic: text('Topic'),
        groupId: text('消费组'),
        saslEnabled: { type: 'boolean', title: '启用 SASL', default: false },
        sasl: {
          ...object({ username: text('用户名'), password: text('密码', { format: 'password' }) }, []),
          title: 'SASL 凭证',
        },
      },
      ['brokers', 'topic', 'groupId']
    ),
  },
  mcp: { name: 'MCP Server', configSchema: object({ path: text('MCP 端点', { default: '/mcp' }) }) },
}
export const sinkPlugins: Record<SinkPlugin, PluginDescriptor> = {
  webhook: {
    name: 'Webhook',
    configSchema: object(
      {
        url: text('接收地址', { format: 'uri' }),
        method: text('请求方法', { enum: ['POST', 'PUT'], default: 'POST' }),
        timeout: { type: 'number', title: '请求超时（毫秒）', minimum: 100, default: 8000 },
      },
      ['url', 'method']
    ),
  },
  feishu_bot: {
    name: '飞书机器人',
    configSchema: object(
      {
        webhookUrl: text('Webhook 地址', { format: 'uri' }),
        secret: text('签名密钥', { format: 'secret' }),
      },
      ['webhookUrl']
    ),
  },
  kafka_producer: {
    name: 'Kafka Producer',
    configSchema: object({ brokers: tags('Broker 地址'), topic: text('Topic') }),
  },
}
export function configDefaults(schema: Schema): JsonObject {
  return Object.fromEntries(
    Object.entries(schema.properties ?? {})
      .filter(([, field]) => field.default !== undefined)
      .map(([key, field]) => [key, field.default!])
  )
}
