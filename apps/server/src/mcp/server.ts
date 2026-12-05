import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, ReadResourceRequestSchema, ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema, McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js'
import type { FastifyInstance } from 'fastify'
import type { JsonObject } from '@hrmc/shared'
import { authenticateAgent, type Actor } from '../core/auth'
import { failure } from '../core/errors'
import type { Services } from '../db/client'
import { callTool, catalogUri, discover, readResource, toolSchemas } from './handlers'

function protocolError(error: unknown) {
  const detail = failure(error).body.error
  return new McpError(ErrorCode.InvalidRequest, detail.code + ' · ' + detail.message, detail)
}
function createServer(services: Services, actor: Actor) {
  const mcp = new McpServer({ name: 'hr-event-center', version: '0.1.0' }, { capabilities: { tools: {}, resources: {} } })
  // Dispatch at the protocol layer so rejected arguments reach the same audited handler as the simulator.
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => discover(services, actor, 'list_tools', {
    tools: Object.entries(toolSchemas).map(([name, schema]) => ({ name, inputSchema: { ...schema, type: 'object' as const } })),
  }))
  mcp.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const result = await callTool(services, actor, params.name, (params.arguments ?? {}) as JsonObject)
      return { content: [{ type: 'text', text: JSON.stringify(result) }] }
    } catch (error) {
      return { isError: true, content: [{ type: 'text', text: JSON.stringify(failure(error).body) }] }
    }
  })
  mcp.server.setRequestHandler(ListResourcesRequestSchema, () => discover(services, actor, 'list_resources', {
    resources: [{ uri: catalogUri, name: '事件目录', mimeType: 'application/json' }],
  }, true).catch(error => { throw protocolError(error) }))
  mcp.server.setRequestHandler(ListResourceTemplatesRequestSchema, () => discover(services, actor, 'list_resource_templates', {
    resourceTemplates: [{ uriTemplate: catalogUri + '/{eventType}', name: '事件参数 Schema', mimeType: 'application/json' }],
  }, true).catch(error => { throw protocolError(error) }))
  mcp.server.setRequestHandler(ReadResourceRequestSchema, async ({ params: { uri } }) => {
    try {
      const result = await readResource(services, actor, uri)
      return { contents: [{ uri, mimeType: 'application/json', text: JSON.stringify(result) }] }
    } catch (error) { throw protocolError(error) }
  })
  return mcp
}
export function mcpRoute(app: FastifyInstance, services: Services) {
  app.route({ method: ['GET', 'DELETE'], url: '/mcp', handler: async (_req, reply) => reply.header('Allow', 'POST').code(405).send() })
  app.post('/mcp', async (req, reply) => {
    const actor = await authenticateAgent(services.db, req.headers.authorization)
    const server = createServer(services, actor)
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
    await server.connect(transport)
    reply.hijack()
    reply.raw.once('close', () => { void server.close().catch(error => req.log.error(error)) })
    await transport.handleRequest(req.raw, reply.raw, req.body)
  })
}
