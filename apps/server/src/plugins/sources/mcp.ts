import { sourcePlugins } from '@hrmc/shared'
import type { EventSourcePlugin } from '../registry'

const descriptor = sourcePlugins.mcp
export const mcpSource: EventSourcePlugin = {
  type: 'mcp', displayName: descriptor.name, mode: descriptor.mode,
  endpoint: descriptor.endpoint, getConfigSchema: () => descriptor.configSchema,
}
