import { setImmediate } from 'node:timers/promises'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { isObject, validatePayload } from '@hrmc/shared'
import type { JsonObject, ToolName } from '@hrmc/shared'
import type { CloudEvent, Employee, Followup, Onboarding } from '../shared/types'

export function analyzeEmployee(employee: Employee): Followup {
  const coreEngineering = employee.departmentName === '产品研发部'
  return { empId: employee.empId, hrbpId: employee.hrbpId, riskLevel: coreEngineering ? 'HIGH' : 'MEDIUM',
    reason: coreEngineering ? '核心研发岗位首日入职，安排技术导师对接' : '常规入职，安排试用期关怀面谈' }
}

export function createAiraAgent(origin: string, mcpApiKey: string, followupType: string) {
  const client = new Client({ name: 'onboarding-aira', version: '1.0' })
  const stopping = new AbortController()
  let connection: Promise<void> | undefined
  const processing = new Map<string, { done: boolean; error?: Error }>()

  async function call(name: ToolName, args: JsonObject): Promise<unknown> {
    const result = await client.callTool({ name, arguments: args })
    const content: unknown = Array.isArray(result.content) ? result.content[0] : undefined
    if (!isObject(content) || content.type !== 'text' || typeof content.text !== 'string') {
      throw new Error(name + ' 缺少文本响应')
    }
    if (result.isError) throw new Error(name + ' 失败 · ' + content.text)
    return JSON.parse(content.text)
  }
  async function processEvent(event: CloudEvent<Onboarding>) {
    // Yield until the webhook handler has sent its 202, including on first connection.
    await setImmediate(undefined, { signal: stopping.signal })
    connection ??= client.connect(new StreamableHTTPClientTransport(new URL('/mcp', origin), {
      requestInit: { headers: { Authorization: 'Bearer ' + mcpApiKey } },
    }))
    await connection
    const catalog = await call('list_event_catalog', { keyword: followupType })
    if (!Array.isArray(catalog) || !catalog.some(d => d.eventType === followupType)) {
      throw new Error('MCP 目录缺少 ' + followupType)
    }
    const contract = await call('get_event_schema', { eventType: followupType })
    if (!isObject(contract) || contract.eventType !== followupType || !isObject(contract.jsonSchema)) {
      throw new Error('MCP 返回了无效的跟进契约')
    }
    for (const employee of event.data.employees) {
      const data = analyzeEmployee(employee)
      const validation = validatePayload(contract.jsonSchema, data, 'STRICT')
      if (!validation.allowed) throw new Error('跟进待办不符合 MCP 契约 · ' + JSON.stringify(validation.errors))
      await call('publish_event', { eventType: followupType, parentId: event.id, subject: employee.empId,
        idempotencyKey: event.id + ':' + employee.empId, data })
    }
  }
  return {
    receive(event: CloudEvent<Onboarding>) {
      if (!processing.has(event.id)) {
        const state: { done: boolean; error?: Error } = { done: false }
        processing.set(event.id, state)
        void processEvent(event).then(() => { state.done = true }, error => {
          state.error = error instanceof Error ? error : new Error(String(error))
        })
      }
      return '接收入职名单，按部门为 ' + event.data.employees.length + ' 名员工创建跟进待办'
    },
    processed(eventId: string) {
      const state = processing.get(eventId)
      if (state?.error) throw state.error
      return state?.done === true
    },
    close() {
      stopping.abort()
      return client.close()
    },
  }
}
