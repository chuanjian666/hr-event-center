import { useState } from 'react'
import { Alert, AutoComplete, Button, Drawer, Form, Input, InputNumber, Popconfirm, Select, Space, Tabs } from 'antd'
import {
  DatabaseOutlined,
  ExperimentOutlined,
  PlayCircleOutlined,
  PlusOutlined,
  SendOutlined,
} from '@ant-design/icons'
import { Link, useSearchParams } from 'react-router-dom'
import {
  activeVersion,
  EVENT_TYPE_EXAMPLE,
  EVENT_TYPE_HINT,
  EVENT_TYPE_MAX_LENGTH,
  EVENT_TYPE_PATTERN,
  type EventDefinition,
  type JsonObject,
  type Preview,
  type PublishResult,
  type Schema,
} from '@hrmc/shared'
import { apiClient, useRuntime } from '../api/client'
import { eventTypes } from '../api/seedData'
import { JsonCodeBlock } from '../components/JsonCodeBlock'
import { VisualSchemaEditor } from '../components/VisualSchemaEditor'
import { StatusBadge } from '../components/StatusBadge'
import {
  DataTable,
  Heading,
  Label,
  Section,
  errorText,
  labeledOpts,
  opts,
  parseObject,
  pretty,
  required,
  timeText,
  useAction,
} from '../components/ui'

function Playground({ def, milestone }: { def: EventDefinition; milestone: string | null }) {
  const { subscriptions } = useRuntime()
  const sample = activeVersion(def).samplePayload
  const [raw, setRaw] = useState(
    pretty(def.eventType === eventTypes.ec && milestone === 'DAY_90' ? { ...sample, milestone } : sample)
  )
  const [subject, setSubject] = useState('emp:E100234')
  const [key, setKey] = useState('')
  const [parent, setParent] = useState('')
  const [result, setResult] = useState<Preview>()
  const [sent, setSent] = useState<PublishResult>()
  const [error, setError] = useState('')
  const act = useAction()
  const [busy, setBusy] = useState(false)
  function clear() {
    setResult(undefined)
    setSent(undefined)
    setError('')
  }
  async function run(send: boolean) {
    clear()
    setBusy(true)
    try {
      const input = {
        eventType: def.eventType,
        data: parseObject(raw),
        subject: subject.trim() || undefined,
        idempotencyKey: key.trim() || undefined,
        parentId: parent.trim() || undefined,
      }
      setResult(await apiClient.dryRun(input))
      if (send) setSent(await apiClient.publishEvent(input))
    } catch (e) {
      setError(errorText(e))
      throw e
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="playground">
      <div className="form-pair">
        <label>
          业务主体 · subject
          <Input
            value={subject}
            onChange={(e) => {
              clear()
              setSubject(e.target.value)
            }}
          />
        </label>
        <label>
          幂等键 · idempotencyKey
          <Input
            placeholder="选填，用于抑制重复发布"
            value={key}
            onChange={(e) => {
              clear()
              setKey(e.target.value)
            }}
          />
        </label>
      </div>
      <label>
        父事件 · parentid
        <Input
          placeholder="选填，输入 evt_… 继承链路"
          value={parent}
          onChange={(e) => {
            clear()
            setParent(e.target.value)
          }}
        />
      </label>
      <label>
        事件参数 · data
        <Input.TextArea
          className="json-input"
          value={raw}
          rows={12}
          spellCheck={false}
          onChange={(e) => {
            clear()
            setRaw(e.target.value)
          }}
        />
      </label>
      <Space wrap>
        <Button
          icon={<PlayCircleOutlined />}
          loading={busy}
          onClick={() => act(() => run(false), '校验与路由预览已完成')}
        >
          试跑校验与路由预览
        </Button>
        <Button
          type="primary"
          icon={<SendOutlined />}
          loading={busy}
          onClick={() => act(() => run(true), '发布请求已处理')}
        >
          模拟真实发布
        </Button>
      </Space>
      {error && <Alert type="error" showIcon message={error} />}
      {sent && (
        <Alert
          type="success"
          showIcon
          message={sent.deduplicated ? '幂等命中，已返回原事件' : '事件已发布'}
          description={
            <>
              {sent.eventId} · 命中 {sent.matchedSubscriptions} 个订阅　
              <Link to={'/traces?event=' + sent.eventId}>查看本次链路追踪 →</Link>
            </>
          }
        />
      )}
      {result && (
        <>
          <h3>
            路由预览 <StatusBadge value={result.validation.status} />
          </h3>
          {!!result.validation.errors.length && (
            <JsonCodeBlock title="校验详情" value={result.validation.errors} />
          )}
          {!result.routes.length && <Alert message="当前事件尚无订阅" type="info" />}
          {result.routes.map((r) => (
            <div className="preview-route" key={r.subscriptionId}>
              <strong>{subscriptions.find((s) => s.id === r.subscriptionId)?.name}</strong>{' '}
              <span className="mono">{r.consumerCode}</span>
              <p>{r.matched ? r.reason : '未命中 · ' + r.reason}</p>
            </div>
          ))}
        </>
      )}
    </div>
  )
}
function VersionEditor({ def }: { def: EventDefinition }) {
  const [version, setVersion] = useState(def.activeSchemaVersion)
  const current = activeVersion(def, version)
  const [schema, setSchema] = useState<Schema>(structuredClone(current.jsonSchema))
  const [sample, setSample] = useState<JsonObject>(structuredClone(current.samplePayload))
  const [valid, setValid] = useState(true)
  const [log, setLog] = useState('')
  const act = useAction()
  function load(v: string) {
    const item = activeVersion(def, v)
    setVersion(v)
    setSchema(structuredClone(item.jsonSchema))
    setSample(structuredClone(item.samplePayload))
    setValid(true)
    setLog('')
  }
  return (
    <>
      <p>{def.description}</p>
      <div className="inline-bar">
        <Select
          aria-label="历史版本"
          value={version}
          onChange={load}
          options={[...def.versions].reverse().map((v) => ({
            value: v.version,
            label: v.version + (v.version === def.activeSchemaVersion ? ' · 生效中' : ' · 历史版本'),
          }))}
        />
        <span className="muted">
          {timeText(current.createdAt)} · {current.changelog}
        </span>
      </div>
      <VisualSchemaEditor
        key={version}
        schema={schema}
        sample={sample}
        onValid={setValid}
        onChange={(s, p) => {
          setSchema(s)
          setSample(p)
        }}
      />
      <div className="inline-bar">
        <Input value={log} onChange={(e) => setLog(e.target.value)} placeholder="版本变更说明" />
        <Popconfirm
          title="发布并切换到新版本？"
          onConfirm={() =>
            act(async () => {
              setVersion(await apiClient.publishVersion(def.eventType, schema, sample, log || '更新事件参数'))
              setLog('')
            }, '新版本已生效')
          }
        >
          <Button type="primary" disabled={!valid}>
            发布新版本
          </Button>
        </Popconfirm>
      </div>
    </>
  )
}
type DefinitionInput = Parameters<typeof apiClient.saveDefinition>[0]
export function EventsPage() {
  const { definitions, sources, subscriptions } = useRuntime()
  const [params, setParams] = useSearchParams()
  const selected = params.get('type') ?? definitions[0]?.eventType
  const def = definitions.find((d) => d.eventType === selected) ?? definitions[0]
  const [detail, setDetail] = useState<string>()
  const opened = definitions.find((d) => d.eventType === detail)
  const [editing, setEditing] = useState<EventDefinition | 'new'>()
  const [form] = Form.useForm<DefinitionInput>()
  const act = useAction()
  const categories = [...new Set(definitions.map((d) => d.category).filter(Boolean))]
  function edit(d?: EventDefinition) {
    form.resetFields()
    form.setFieldsValue({
      category: '',
      validationMode: 'STRICT',
      sourceCode: sources[0]?.code,
      ...d,
      retentionDays: d?.retentionDays ?? 7,
    })
    setEditing(d ?? 'new')
  }
  return (
    <>
      <Heading
        title="事件目录"
        description="维护 HR 事件契约、参数版本，在 Playground 验证订阅路由。"
        action={
          <Button type="primary" icon={<PlusOutlined />} onClick={() => edit()}>
            新建事件定义
          </Button>
        }
      />
      <Tabs
        activeKey={params.get('tab') === 'playground' ? 'playground' : 'catalog'}
        onChange={(tab) => setParams({ ...Object.fromEntries(params), tab })}
        items={[
          {
            key: 'catalog',
            label: (
              <>
                <DatabaseOutlined /> 事件定义
              </>
            ),
            children: (
              <Section title="业务事件目录">
                <DataTable
                  rows={definitions}
                  filter={{
                    label: '全部业务域',
                    values: categories,
                    get: (r) => r.category,
                  }}
                  columns={[
                    { title: '事件名称 / 类型', render: (_, r) => <Label name={r.name} code={r.eventType} /> },
                    { title: '所属事件源', dataIndex: 'sourceCode' },
                    { title: '业务域', dataIndex: 'category' },
                    { title: '版本', dataIndex: 'activeSchemaVersion' },
                    { title: '保留期', render: (_, r) => `${r.retentionDays ?? 7} 天` },
                    { title: '校验', render: (_, r) => <StatusBadge value={r.validationMode} /> },
                    {
                      title: '订阅数',
                      render: (_, r) => subscriptions.filter((s) => s.eventType === r.eventType).length,
                    },
                    {
                      title: '操作',
                      render: (_, r) => (
                        <Space size={0}>
                          <Button type="link" onClick={() => setDetail(r.eventType)}>
                            参数与版本
                          </Button>
                          <Button type="link" onClick={() => edit(r)}>
                            配置
                          </Button>
                          <Button
                            type="link"
                            onClick={() => setParams({ tab: 'playground', type: r.eventType })}
                          >
                            试跑
                          </Button>
                        </Space>
                      ),
                    },
                  ]}
                />
              </Section>
            ),
          },
          {
            key: 'playground',
            label: (
              <>
                <ExperimentOutlined /> Event Playground
              </>
            ),
            children: !def ? <Alert type="info" message="请先创建事件定义。" /> : (
              <Section title="Event Playground" extra={<StatusBadge value={def.validationMode} />}>
                <div className="panel-body">
                  <label>
                    选择事件
                    <Select
                      value={def.eventType}
                      onChange={(type) => setParams({ tab: 'playground', type })}
                      options={definitions.map((d) => ({
                        value: d.eventType,
                        label: d.name + ' · ' + d.eventType,
                      }))}
                    />
                  </label>
                  <Playground
                    key={def.eventType + def.activeSchemaVersion + params.get('milestone')}
                    def={def}
                    milestone={params.get('milestone')}
                  />
                </div>
              </Section>
            ),
          },
        ]}
      />
      <Drawer
        width={900}
        title={opened?.name + ' · 参数与版本'}
        open={!!opened}
        onClose={() => setDetail(undefined)}
        destroyOnClose
      >
        {opened && <VersionEditor key={opened.id} def={opened} />}
      </Drawer>
      <Drawer
        width={520}
        open={!!editing}
        onClose={() => setEditing(undefined)}
        title={editing === 'new' ? '新建事件定义' : '事件配置'}
        forceRender
        extra={
          <Button type="primary" onClick={() => form.submit()}>
            保存
          </Button>
        }
      >
        <Form
          layout="vertical"
          form={form}
          onFinish={(values) =>
            act(async () => {
              if (editing === 'new' && definitions.some((d) => d.eventType === values.eventType))
                throw new Error('事件类型已存在')
              await apiClient.saveDefinition(values)
              setEditing(undefined)
            }, '事件定义已保存')
          }
        >
          <Form.Item
            label="事件类型"
            name="eventType"
            rules={editing === 'new' ? [
              ...required,
              { pattern: EVENT_TYPE_PATTERN, message: EVENT_TYPE_HINT },
              { max: EVENT_TYPE_MAX_LENGTH, message: '事件类型最多 ' + EVENT_TYPE_MAX_LENGTH + ' 个字符' },
            ] : undefined}
            extra={editing === 'new' ? EVENT_TYPE_HINT : undefined}
          >
            <Input disabled={editing !== 'new'} placeholder={'如 ' + EVENT_TYPE_EXAMPLE} />
          </Form.Item>
          <Form.Item label="中文名称" name="name" rules={required}>
            <Input />
          </Form.Item>
          <Form.Item label="业务语义" name="description" rules={required}>
            <Input.TextArea />
          </Form.Item>
          <Form.Item label="事件源" name="sourceCode" rules={required}>
            <Select options={opts(sources.map((s) => s.code))} disabled={editing !== 'new'} />
          </Form.Item>
          <Form.Item
            label="业务域"
            name="category"
            rules={[{ required: true, whitespace: true, message: '请选择或输入业务域' }]}
          >
            <AutoComplete
              options={opts(categories)}
              placeholder="选择已有业务域，或直接输入新标签（如 入职管理、绩效考核）"
              filterOption={(input, option) =>
                String(option?.label ?? '')
                  .toLowerCase()
                  .includes(input.trim().toLowerCase())
              }
            />
          </Form.Item>
          <Form.Item label="校验模式" name="validationMode">
            <Select options={labeledOpts(['STRICT', 'WARN', 'NONE'])} />
          </Form.Item>
          <Form.Item
            label="过期时间（天）"
            name="retentionDays"
            rules={[...required, { type: 'integer', min: 1, max: 36500, message: '请输入 1 至 36500 天的整数' }]}
            extra="默认 7 天，最小 1 天；到期后系统将自动删除过期事件实例与投递记录（修改后按最新天数清理历史数据）。"
          >
            <InputNumber min={1} max={36500} precision={0} addonAfter="天" />
          </Form.Item>
        </Form>
      </Drawer>
    </>
  )
}
