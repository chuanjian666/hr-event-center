import { sourcePlugins } from '@hrmc/shared'
import type { EventSourcePlugin } from '../registry'

const descriptor = sourcePlugins.http_push
export const httpPush: EventSourcePlugin = {
  type: 'http_push', displayName: descriptor.name, mode: descriptor.mode,
  endpoint: descriptor.endpoint, getConfigSchema: () => descriptor.configSchema,
}
