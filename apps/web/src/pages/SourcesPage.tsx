import { useState } from 'react'
import { App, Button, Drawer, Form, Input, Select, Space } from 'antd'
import { ApiOutlined, CopyOutlined, KeyOutlined, PlusOutlined } from '@ant-design/icons'
import { configDefaults, sourcePlugins, type EventSource, type SourcePlugin } from '@hrmc/shared'
import { apiClient, apiMode, supportedSourcePlugins, useRuntime } from '../api/client'
import { SchemaConfigForm } from '../components/SchemaConfigForm'
import { StatusBadge } from '../components/StatusBadge'
import { OneTimeKey } from '../components/OneTimeKey'
import { Confirm, DataTable, Heading, Label, labeledOpts, required, Section, useAction } from '../components/ui'

export function SourcesPage() {
  const { sources } = useRuntime()
  const { message } = App.useApp()
  const [editing, edit] = useState<EventSource | 'new'>()
  const [secret, showSecret] = useState<string>()
  const [form] = Form.useForm<EventSource>()
  const plugin: SourcePlugin = Form.useWatch('pluginType', form) ?? 'http_push'
  const descriptor = sourcePlugins[plugin]
  const hasConfigFields = Object.keys(descriptor.configSchema.properties ?? {}).length > 0
  const endpointUrl = descriptor.endpoint ? location.origin + descriptor.endpoint.path : ''
  const act = useAction()
  const start = (source?: EventSource) => {
    form.resetFields()
    form.setFieldsValue(
      source ?? {
        id: '',
        code: '',
        name: '',
        pluginType: 'http_push',
        sourceKind: 'SERVICE',
        status: 'ENABLED',
        config: {},
      }
    )
    edit(source ?? 'new')
  }
  return (
    <>
      <Heading
        title="事件源管理"
        description={apiMode === 'http' ? '管理 HTTP Push 与 MCP 事件接入配置。' : '管理上游系统、飞书长连接与 Agent 的事件接入配置。'}
        action={
          <Button type="primary" icon={<PlusOutlined />} onClick={() => start()}>
            新建事件源
          </Button>
        }
      />
      <Section
        title={
          <>
            <ApiOutlined /> 接入事件源 <small>{sources.length}</small>
          </>
        }
      >
        <DataTable
          rows={sources}
          filter={{ label: '全部状态', values: ['ENABLED', 'DISABLED', 'ERROR'], get: (r) => r.status }}
          columns={[
            { title: '事件源', render: (_, r) => <Label name={r.name} code={r.code} /> },
            { title: '类型', render: (_, r) => <StatusBadge value={r.sourceKind} /> },
            { title: '接入插件', dataIndex: 'pluginType', className: 'mono' },
            { title: '状态', render: (_, r) => <StatusBadge value={r.status} /> },
            {
              title: '操作',
              render: (_, r) => (
                <Space size={1}>
                  <Button type="link" size="small" onClick={() => start(r)}>
                    编辑
                  </Button>
                  <Confirm
                    title={'确认' + (r.status === 'ENABLED' ? '停用' : '启用') + r.name + '？'}
                    onConfirm={() => act(() => apiClient.toggleSource(r.code), '事件源状态已更新')}
                  >
                    {r.status === 'ENABLED' ? '停用' : '启用'}
                  </Confirm>
                  {r.apiKeyPrefix && (
                    <Confirm
                      title="更换当前 API Key？"
                      onConfirm={() =>
                        act(async () => showSecret(await apiClient.rotateKey(r.code, 'source')), 'API Key 已更换')
                      }
                    >
                      更换 Key
                    </Confirm>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </Section>
      <Drawer
        title={editing === 'new' ? '新建事件源' : '编辑事件源'}
        open={!!editing}
        onClose={() => edit(undefined)}
        width={530}
        forceRender
        extra={
          <Button type="primary" onClick={() => form.submit()}>
            保存
          </Button>
        }
      >
        <Form
          form={form}
          layout="vertical"
          onFinish={(values) =>
            act(async () => {
              const key = await apiClient.saveSource({
                ...(editing === 'new' ? {} : editing),
                ...values,
                config: values.config ?? {},
                id: editing && editing !== 'new' ? editing.id : '',
                status: editing && editing !== 'new' ? editing.status : 'ENABLED',
              })
              edit(undefined)
              if (key) showSecret(key)
            }, '事件源配置已保存')
          }
        >
          <Form.Item name="name" label="事件源名称" rules={required}>
            <Input />
          </Form.Item>
          <div className="form-pair">
            <Form.Item
              name="code"
              label="唯一编码"
              rules={[...required, { pattern: /^[a-z][a-z0-9-]*$/, message: '使用小写字母、数字及连字符' }]}
            >
              <Input disabled={editing !== 'new'} />
            </Form.Item>
            <Form.Item name="sourceKind" label="来源类型" rules={required}>
              <Select options={labeledOpts(['SERVICE', 'SAAS', 'AGENT'])} />
            </Form.Item>
          </div>
          <Form.Item name="pluginType" label="接入插件" rules={required}>
            <Select
              options={supportedSourcePlugins().map((value) => ({
                value,
                label: sourcePlugins[value].name + ' · ' + value,
              }))}
              onChange={(v: SourcePlugin) =>
                form.setFieldValue('config', configDefaults(sourcePlugins[v].configSchema))
              }
            />
          </Form.Item>
          {hasConfigFields && (
            <>
              <h3>插件配置</h3>
              <SchemaConfigForm key={plugin} schema={descriptor.configSchema} path={['config']} />
            </>
          )}
          {descriptor.endpoint && (
            <>
              <h3>接入指引</h3>
              <div className="form-box ingest-guide">
                <div className="muted">事件中心固定接收端点（被动推送，无需填写上游地址）</div>
                <div className="endpoint">
                  <b>{descriptor.endpoint.method}</b>
                  <code className="mono">{endpointUrl}</code>
                  <Button
                    size="small"
                    icon={<CopyOutlined />}
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(endpointUrl)
                        void message.success('接入地址已复制')
                      } catch {
                        void message.error('请手动复制接入地址')
                      }
                    }}
                  >
                    复制
                  </Button>
                </div>
                <div>
                  <span className="muted">鉴权方式</span> <code>{descriptor.endpoint.authHint}</code>
                </div>
                <div className="muted">
                  <KeyOutlined />{' '}
                  {apiMode === 'http' && plugin === 'mcp'
                    ? '使用同编码 AGENT 消费者的 MCP Key'
                    : editing && editing !== 'new' && editing.apiKeyPrefix
                    ? editing.apiKeyPrefix + '••••••'
                    : '保存后将自动签发一次性 API Key'}
                </div>
              </div>
            </>
          )}
        </Form>
      </Drawer>
      <OneTimeKey value={secret} close={() => showSecret(undefined)} />
    </>
  )
}
