import { useEffect, useState } from 'react'
import { Alert, App, Button, Input, Select, Space, Tabs } from 'antd'
import { ApiOutlined, CodeOutlined, FileSearchOutlined, PlayCircleOutlined } from '@ant-design/icons'
import { activeVersion, DomainError, toolScopes, type JsonObject, type ToolName } from '@hrmc/shared'
import { apiClient, apiMode, useRuntime } from '../api/client'
import { eventTypes } from '../api/seedData'
import { JsonCodeBlock } from '../components/JsonCodeBlock'
import { StatusBadge } from '../components/StatusBadge'
import {
  DataTable,
  Heading,
  Section,
  errorText,
  opts,
  parseObject,
  pretty,
  timeText,
  useAction,
} from '../components/ui'

const names: Record<ToolName, string> = {
  list_event_catalog: '检索事件目录',
  get_event_schema: '获取参数 Schema',
  publish_event: '发布事件',
}
function ResourcePreview({ actor, uri }: { actor: string; uri: string }) {
  const { definitions } = useRuntime()
  const catalogVersion = JSON.stringify(definitions.map(d => [d.eventType, d.name, d.description, d.category, d.status, d.activeSchemaVersion]))
  const [output, setOutput] = useState<{ value?: unknown; error?: string }>({})
  useEffect(() => {
    let current = true
    apiClient
      .readResource(actor, uri)
      .then((value) => {
        if (current) setOutput({ value })
      })
      .catch((error) => {
        if (current) setOutput({ error: errorText(error) })
      })
    return () => {
      current = false
    }
  }, [actor, uri, catalogVersion])
  if (output.error) return <Alert type="warning" message={output.error} />
  return output.value === undefined ? (
    <p className="muted">读取资源中…</p>
  ) : (
    <JsonCodeBlock title={uri} value={output.value} />
  )
}
export function McpHubPage() {
  const s = useRuntime()
  const [selectedActor, setActor] = useState('agent-aira')
  const agents = s.consumers.filter((c) => c.consumerType === 'AGENT')
  const consumer = agents.find((c) => c.code === selectedActor) ?? agents[0]
  const [tool, setTool] = useState<ToolName>('list_event_catalog')
  const [raw, setRaw] = useState('{}')
  const [response, setResponse] = useState<{ value: unknown; ok: boolean }>()
  const [resource, setResource] = useState('catalog')
  const [type, setType] = useState(s.definitions[0]?.eventType ?? '')
  const act = useAction()
  const { message } = App.useApp()
  if (!consumer) return <Alert type="info" showIcon message="请先在消费者注册表中注册一个 AGENT 类型的模拟身份。" />
  const actor = consumer.code
  function demo(t: ToolName): JsonObject {
    const followup = s.definitions.find((d) => d.eventType === eventTypes.followup) ?? s.definitions.find(d => d.sourceCode === actor)
    switch (t) {
      case 'list_event_catalog':
        return {}
      case 'get_event_schema':
        return { eventType: s.definitions.find(d => d.eventType === eventTypes.ec)?.eventType ?? s.definitions[0]?.eventType ?? '' }
      case 'publish_event': {
        if (!followup) return { eventType: '', data: {} }
        const parent = s.instances.find(e => e.eventType === eventTypes.ec)
        return {
          eventType: followup.eventType,
          subject: 'emp:E100234',
          ...(parent && { parentId: parent.id }),
          data: activeVersion(followup).samplePayload,
        }
      }
    }
  }
  function choose(t: ToolName, a: string) {
    setTool(t)
    setActor(a)
    setRaw(pretty(demo(t)))
    setResponse(undefined)
  }
  const config = {
    mcpServers: {
      'hr-event-center': {
        type: 'streamable-http',
        url: location.origin + '/mcp',
        headers: { Authorization: 'Bearer ' + consumer.mcpKeyPrefix + '••••••' },
      },
    },
  }
  const available = s.definitions.filter((d) => d.status === 'ACTIVE')
  const selectedType = type || available[0]?.eventType || ''
  const uri = 'hrmc://catalog/events' + (resource === 'schema' ? '/' + selectedType : '')
  return (
    <>
      <Heading
        title="MCP 接入中心"
        description="以 AGENT 身份模拟 MCP 调用，验证事件目录发现与事件发布权限。"
        action={
          <Select
            aria-label="模拟身份"
            value={actor}
            onChange={(v) => choose(tool, v)}
            options={agents.map((c) => ({ value: c.code, label: c.name + ' · ' + c.code }))}
          />
        }
      />
      <div className="mcp-grid">
        <Section
          title={
            <>
              <CodeOutlined /> Tool 模拟器
            </>
          }
          extra={<StatusBadge value={consumer.consumerType} />}
        >
          <div className="panel-body">
            <label>
              调用工具
              <Select
                value={tool}
                onChange={(v) => choose(v, actor)}
                options={Object.entries(names).map(([v, n]) => ({ value: v as ToolName, label: v + ' · ' + n }))}
              />
            </label>
            <div className="scope-line">
              <span>所需权限</span>
              <code>{toolScopes[tool]}</code>
              <StatusBadge
                value={consumer.mcpScopes.includes(toolScopes[tool]) ? 'ACTIVE' : 'SUSPENDED'}
                label={consumer.mcpScopes.includes(toolScopes[tool]) ? '已授权' : '无权限'}
              />
            </div>
            <label>
              请求参数
              <Input.TextArea
                rows={9}
                className="json-input"
                value={raw}
                spellCheck={false}
                onChange={(e) => {
                  setRaw(e.target.value)
                  setResponse(undefined)
                }}
              />
            </label>
            <Space wrap>
              <Button
                type="primary"
                icon={<PlayCircleOutlined />}
                onClick={() =>
                  act(async () => {
                    try {
                      const result = await apiClient.callTool(actor, tool, parseObject(raw))
                      setResponse({ ok: true, value: result })
                    } catch (error) {
                      setResponse({
                        ok: false,
                        value: {
                          error: {
                            code: error instanceof DomainError ? error.code : 'INVALID_JSON',
                            message: errorText(error),
                          },
                        },
                      })
                      throw error
                    }
                  }, '工具调用成功')
                }
              >
                执行工具
              </Button>
              <Button onClick={() => choose(tool, actor)}>载入示例</Button>
              {tool === 'publish_event' && (
                <Button
                  onClick={() => {
                    const parent = s.instances.find((e) => e.eventType === eventTypes.followup)
                    if (!parent) {
                      void message.info('请先发布一条试用期跟进待办，再载入循环示例。')
                      return
                    }
                    const args = demo(tool)
                    args.parentId = parent.id
                    setRaw(pretty(args))
                    setResponse(undefined)
                  }}
                >
                  载入循环示例
                </Button>
              )}
            </Space>
            {response && <JsonCodeBlock title={response.ok ? '工具响应' : '调用错误'} value={response.value} />}
          </div>
        </Section>
        <Section
          title={
            <>
              <ApiOutlined /> 接入配置
            </>
          }
        >
          <div className="panel-body">
            <div className="endpoint">
              <b>POST</b>
              <code>/mcp</code>
              <span>Streamable HTTP</span>
            </div>
            <JsonCodeBlock title="Agent 平台配置" value={config} />
            <p className="muted">{apiMode === 'http' ? '使用已启用 AGENT 的完整 MCP Key，通过 Streamable HTTP 连接 /mcp。' : '原型在本地模拟请求。接入服务时替换服务地址与完整 MCP Key。'}</p>
            <h4>当前身份权限</h4>
            <div className="scopes">
              {consumer.mcpScopes.map((scope) => (
                <span key={scope}>{scope}</span>
              ))}
            </div>
          </div>
        </Section>
      </div>
      <Tabs
        items={[
          {
            key: 'resources',
            label: (
              <>
                <FileSearchOutlined /> Resources 预览
              </>
            ),
            children: (
              <Section title="只读事件资源">
                <div className="panel-body">
                  <Space wrap>
                    <Select
                      aria-label="资源 URI"
                      value={resource}
                      onChange={setResource}
                      options={[
                        { value: 'catalog', label: 'hrmc://catalog/events' },
                        { value: 'schema', label: 'hrmc://catalog/events/{eventType}' },
                      ]}
                    />
                    {resource === 'schema' && (
                      <Select value={selectedType} onChange={setType} options={opts(available.map((d) => d.eventType))} />
                    )}
                  </Space>
                  <ResourcePreview
                    key={actor + uri + consumer.status + consumer.mcpScopes.join()}
                    actor={actor}
                    uri={uri}
                  />
                </div>
              </Section>
            ),
          },
          {
            key: 'audit',
            label: '工具调用记录',
            children: (
              <Section title="MCP 调用审计">
                <DataTable
                  rows={s.auditLogs}
                  filter={{ label: '全部身份', values: agents.map((c) => c.code), get: (l) => l.actor }}
                  columns={[
                    { title: '调用时间', render: (_, l) => timeText(l.createdAt) },
                    { title: '身份', dataIndex: 'actor' },
                    { title: '工具', dataIndex: 'action' },
                    { title: '结果', dataIndex: 'result' },
                  ]}
                />
              </Section>
            ),
          },
        ]}
      />
    </>
  )
}
