import { useState } from 'react'
import { Alert, App, Button, Checkbox, Drawer, Form, Input, InputNumber, Select, Space, Switch, Tabs } from 'antd'
import { ApartmentOutlined, FilterOutlined, PlusOutlined, TeamOutlined } from '@ant-design/icons'
import { useSearchParams } from 'react-router-dom'
import {
  activeVersion,
  configDefaults,
  scopes,
  sinkPlugins,
  type Consumer,
  type JsonObject,
  type SinkPlugin,
  type Subscription,
} from '@hrmc/shared'
import { apiClient, useRuntime } from '../api/client'
import { defaultDigest, defaultRetry } from '../api/seedData'
import { OneTimeKey } from '../components/OneTimeKey'
import { JsonCodeBlock } from '../components/JsonCodeBlock'
import { SchemaConfigForm } from '../components/SchemaConfigForm'
import { StatusBadge } from '../components/StatusBadge'
import {
  Confirm,
  DataTable,
  errorText,
  Heading,
  Label,
  opts,
  required,
  Section,
  useAction,
} from '../components/ui'

function ConsumerForm({ item, close }: { item?: Consumer; close: () => void }) {
  const [form] = Form.useForm<Consumer>()
  const act = useAction()
  const { modal } = App.useApp()
  function save(values: Consumer) {
    const persist = () =>
      act(async () => {
        await apiClient.saveConsumer({
          ...values,
          ownerContact: values.ownerContact ?? '',
          mcpScopes: values.mcpScopes ?? [],
          id: item?.id ?? '',
          signingSecretPrefix: item?.signingSecretPrefix ?? '',
          mcpKeyPrefix: item?.mcpKeyPrefix ?? '',
        })
        close()
      }, '消费者已保存')
    if (item?.status === 'ACTIVE' && values.status === 'SUSPENDED') {
      modal.confirm({
        title: '暂停此消费者？',
        content: '其订阅路由与 MCP 权限将暂停生效。',
        okText: '确认暂停',
        onOk: persist,
      })
    } else void persist()
  }
  return (
    <Drawer
      open
      width={530}
      title={item ? '编辑消费者' : '注册消费者'}
      onClose={close}
      extra={
        <Button type="primary" onClick={() => form.submit()}>
          保存
        </Button>
      }
    >
      <Form
        form={form}
        layout="vertical"
        initialValues={
          item ?? { consumerType: 'AGENT', mcpScopes: ['catalog:read'], rateLimitPerMin: 120, status: 'ACTIVE' }
        }
        onFinish={save}
      >
        <Form.Item name="name" label="消费者名称" rules={required}>
          <Input />
        </Form.Item>
        <Form.Item
          name="code"
          label="唯一编码"
          rules={[...required, { pattern: /^[a-z][a-z0-9-]*$/, message: '使用小写字母、数字及连字符' }]}
        >
          <Input disabled={!!item} />
        </Form.Item>
        <div className="form-pair">
          <Form.Item name="consumerType" label="类型" rules={required}>
            <Select options={opts(['AGENT', 'SYSTEM', 'BOT'])} />
          </Form.Item>
          <Form.Item name="status" label="状态">
            <Select options={opts(['ACTIVE', 'SUSPENDED'])} />
          </Form.Item>
        </div>
        <Form.Item name="ownerName" label="负责人" rules={required}>
          <Input />
        </Form.Item>
        <Form.Item name="ownerContact" label="联系方式">
          <Input />
        </Form.Item>
        <Form.Item name="rateLimitPerMin" label="每分钟请求上限" rules={required}>
          <InputNumber min={1} precision={0} />
        </Form.Item>
        <Form.Item name="mcpScopes" label="MCP 权限">
          <Checkbox.Group options={[...scopes]} />
        </Form.Item>
      </Form>
    </Drawer>
  )
}
function normalizeTransformRule(rule: Subscription['transformRule']): Subscription['transformRule'] {
  switch (rule.mode) {
    case 'ALLOWLIST':
      return { mode: rule.mode, includeFields: rule.includeFields ?? [] }
    case 'REDACT':
      return { mode: rule.mode, redactFields: rule.redactFields ?? [] }
    case 'NONE':
      return { mode: rule.mode }
  }
}

function SubscriptionForm({ item, close }: { item?: Subscription; close: () => void }) {
  const s = useRuntime()
  const [form] = Form.useForm<Subscription>()
  const act = useAction()
  const [preview, setPreview] = useState<JsonObject>()
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string }>()
  const sink: SinkPlugin = Form.useWatch('sinkType', form) ?? item?.sinkType ?? 'webhook'
  const mode = Form.useWatch(['transformRule', 'mode'], form)
  const delivery = Form.useWatch('deliveryMode', form)
  const windowType = Form.useWatch(['digestConfig', 'windowType'], form)
  const eventType = Form.useWatch('eventType', form) ?? item?.eventType ?? s.definitions[0].eventType
  const def = s.definitions.find((d) => d.eventType === eventType)!
  function clear() {
    setFeedback(undefined)
    setPreview(undefined)
  }
  const defaults: Partial<Subscription> = {
    consumerCode: s.consumers[0].code,
    eventType: s.definitions[0].eventType,
    sinkType: 'webhook',
    sinkConfig: configDefaults(sinkPlugins.webhook.configSchema),
    filterExpr: '',
    transformRule: { mode: 'NONE' },
    deliveryMode: 'REALTIME',
    digestConfig: defaultDigest,
    retryPolicy: defaultRetry,
    shadowMode: false,
  }
  async function trial(outbound: boolean) {
    const values = form.getFieldsValue(true)
    clear()
    try {
      const result = await apiClient.previewFilter(
        outbound ? '' : (values.filterExpr ?? ''),
        outbound ? normalizeTransformRule(values.transformRule) : { mode: 'NONE' },
        activeVersion(def).samplePayload
      )
      if (outbound) setPreview(result.outbound)
      else setFeedback({ ok: true, text: 'CEL 结果 · ' + result.matched })
    } catch (error) {
      setFeedback({ ok: false, text: errorText(error) })
    }
  }
  return (
    <Drawer
      width={660}
      open
      title={item ? '编辑订阅' : '新建订阅'}
      onClose={close}
      extra={
        <Button type="primary" onClick={() => form.submit()}>
          保存订阅
        </Button>
      }
    >
      <Form
        layout="vertical"
        form={form}
        initialValues={{ ...defaults, ...item }}
        onValuesChange={clear}
        onFinish={() =>
          act(async () => {
            const values = form.getFieldsValue(true)
            await apiClient.saveSubscription({
              ...values,
              transformRule: normalizeTransformRule(values.transformRule),
              id: item?.id ?? '',
              filterExpr: values.filterExpr ?? '',
              status: item?.status ?? 'ACTIVE',
              digestConfig:
                values.deliveryMode === 'DIGEST' ? { ...defaultDigest, ...values.digestConfig } : undefined,
            })
            close()
          }, '订阅规则已保存')
        }
      >
        <h3>基础绑定</h3>
        <Form.Item name="name" label="订阅名称" rules={required}>
          <Input />
        </Form.Item>
        <Form.Item name="consumerCode" label="消费者" rules={required}>
          <Select
            options={s.consumers.map((c) => ({ value: c.code, label: c.name + ' · ' + c.code }))}
            disabled={!!item}
          />
        </Form.Item>
        <Form.Item name="eventType" label="目标事件" rules={required}>
          <Select
            options={s.definitions.map((d) => ({ value: d.eventType, label: d.name + ' · ' + d.eventType }))}
            disabled={!!item}
          />
        </Form.Item>
        {def.sensitivityLevel === 'CONFIDENTIAL' && (
          <Alert type="warning" showIcon message="机密事件订阅保存后进入待审批状态。" />
        )}
        <Form.Item name="sinkType" label="投递端插件" rules={required}>
          <Select
            options={opts(Object.keys(sinkPlugins))}
            onChange={(v: SinkPlugin) =>
              form.setFieldValue('sinkConfig', configDefaults(sinkPlugins[v].configSchema))
            }
          />
        </Form.Item>
        <SchemaConfigForm key={sink} schema={sinkPlugins[sink].configSchema} path={['sinkConfig']} />
        <h3>过滤与字段保护</h3>
        <Form.Item name="filterExpr" label="CEL 过滤规则">
          <Input.TextArea className="json-input" rows={2} placeholder="data.milestone == 'DAY_1'" />
        </Form.Item>
        <Button icon={<FilterOutlined />} onClick={() => void trial(false)}>
          用事件示例试跑
        </Button>
        {feedback && <Alert type={feedback.ok ? 'info' : 'error'} message={feedback.text} showIcon />}
        <Form.Item name={['transformRule', 'mode']} label="出站字段策略" rules={required}>
          <Select options={opts(['NONE', 'ALLOWLIST', 'REDACT'])} />
        </Form.Item>
        {mode && mode !== 'NONE' && (
          <Form.Item
            name={['transformRule', mode === 'ALLOWLIST' ? 'includeFields' : 'redactFields']}
            label={mode === 'ALLOWLIST' ? '白名单保留字段' : '掩码脱敏字段'}
            rules={required}
          >
            <Select
              mode="tags"
              tokenSeparators={[',']}
              placeholder="employees[].hrbpId"
              options={opts(Object.keys(activeVersion(def).fieldSemantics))}
            />
          </Form.Item>
        )}
        <Button onClick={() => void trial(true)}>预览出站报文</Button>
        {preview && <JsonCodeBlock title="出站参数预览" value={preview} />}
        <h3>投递与重试</h3>
        <Form.Item name="deliveryMode" label="投递模式" rules={required}>
          <Select options={opts(['REALTIME', 'DIGEST'])} />
        </Form.Item>
        {delivery === 'DIGEST' && (
          <div className="form-box">
            <Form.Item name={['digestConfig', 'windowType']} label="聚合窗口">
              <Select options={opts(['INTERVAL', 'CRON'])} />
            </Form.Item>
            {windowType === 'CRON' ? (
              <Form.Item name={['digestConfig', 'cron']} label="Cron 表达式（本地时间）" rules={required}>
                <Input placeholder="0 9 * * *" />
              </Form.Item>
            ) : (
              <Form.Item name={['digestConfig', 'intervalSeconds']} label="窗口间隔（秒）" rules={required}>
                <InputNumber min={1} precision={0} />
              </Form.Item>
            )}
            <div className="form-pair">
              <Form.Item name={['digestConfig', 'groupBy']} label="分组键">
                <Input placeholder="data.departmentCode" />
              </Form.Item>
              <Form.Item name={['digestConfig', 'maxBatchSize']} label="最大批次" rules={required}>
                <InputNumber min={1} precision={0} />
              </Form.Item>
            </div>
          </div>
        )}
        <div className="form-pair">
          {(
            [
              ['maxAttempts', '最大尝试次数'],
              ['initialDelaySec', '初始延迟（秒）'],
              ['backoffMultiplier', '退避倍数'],
              ['timeoutMs', '投递超时（毫秒）'],
            ] as const
          ).map(([key, label]) => (
            <Form.Item key={key} name={['retryPolicy', key]} label={label} rules={required}>
              <InputNumber min={1} precision={0} />
            </Form.Item>
          ))}
        </div>
        <Form.Item name="shadowMode" valuePropName="checked" label="Shadow 影子模式">
          <Switch />
        </Form.Item>
      </Form>
    </Drawer>
  )
}
export function SubscriptionsPage() {
  const s = useRuntime()
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'rules' ? 'rules' : 'consumers'
  const [consumer, setConsumer] = useState<Consumer | 'new'>()
  const [rule, setRule] = useState<Subscription | 'new'>()
  const [secret, setSecret] = useState<string>()
  const act = useAction()
  const transition = (id: string, action: 'approve' | 'reject' | 'pause' | 'resume') =>
    act(() => apiClient.transitionSubscription(id, action), '订阅状态已更新')
  return (
    <>
      <Heading
        title="消费者与订阅"
        description="管理 Agent 身份、MCP 权限与事件订阅规则。"
        action={
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => (tab === 'rules' ? setRule('new') : setConsumer('new'))}
          >
            {tab === 'rules' ? '新建订阅' : '注册消费者'}
          </Button>
        }
      />
      <Tabs
        activeKey={tab}
        onChange={(t) => setParams({ tab: t })}
        items={[
          {
            key: 'consumers',
            label: (
              <>
                <TeamOutlined /> 消费者注册表
              </>
            ),
            children: (
              <Section title="消费者与 Agent">
                <DataTable
                  rows={s.consumers}
                  filter={{ label: '全部类型', values: ['AGENT', 'SYSTEM', 'BOT'], get: (c) => c.consumerType }}
                  columns={[
                    { title: '消费者', render: (_, c) => <Label name={c.name} code={c.code} /> },
                    { title: '类型', render: (_, c) => <StatusBadge value={c.consumerType} /> },
                    { title: '负责人', dataIndex: 'ownerName' },
                    { title: '限流 / 分钟', dataIndex: 'rateLimitPerMin' },
                    {
                      title: 'MCP 权限',
                      render: (_, c) => (
                        <div className="scopes">
                          {c.mcpScopes.map((v) => (
                            <span key={v}>{v}</span>
                          ))}
                        </div>
                      ),
                    },
                    { title: '状态', render: (_, c) => <StatusBadge value={c.status} /> },
                    {
                      title: '操作',
                      render: (_, c) => (
                        <Space size={0}>
                          <Button type="link" size="small" onClick={() => setConsumer(c)}>
                            编辑
                          </Button>
                          {(['mcp', 'signing'] as const).map((kind) => (
                            <Confirm
                              title="确认轮换当前凭证？"
                              key={kind}
                              onConfirm={() =>
                                act(async () => setSecret(await apiClient.rotateKey(c.code, kind)), '凭证已轮换')
                              }
                            >
                              {kind === 'mcp' ? '轮换 MCP Key' : '轮换签名'}
                            </Confirm>
                          ))}
                        </Space>
                      ),
                    },
                  ]}
                />
              </Section>
            ),
          },
          {
            key: 'rules',
            label: (
              <>
                <ApartmentOutlined /> 订阅与路由规则
              </>
            ),
            children: (
              <Section title="订阅规则">
                <DataTable
                  rows={s.subscriptions}
                  filter={{
                    label: '全部状态',
                    values: ['ACTIVE', 'PAUSED', 'PENDING_APPROVAL', 'REJECTED'],
                    get: (r) => r.status,
                  }}
                  columns={[
                    { title: '订阅 / 目标事件', render: (_, r) => <Label name={r.name} code={r.eventType} /> },
                    {
                      title: '消费者',
                      render: (_, r) => (
                        <div className="cell-label">
                          {r.consumerCode}
                          <StatusBadge value={s.consumers.find((c) => c.code === r.consumerCode)!.consumerType} />
                        </div>
                      ),
                    },
                    { title: '投递端', dataIndex: 'sinkType' },
                    {
                      title: '投递模式',
                      render: (_, r) => (
                        <Space>
                          <StatusBadge value={r.deliveryMode} />
                          {r.shadowMode && <StatusBadge value="SHADOW" />}
                        </Space>
                      ),
                    },
                    { title: '状态', render: (_, r) => <StatusBadge value={r.status} /> },
                    {
                      title: '操作',
                      render: (_, r) => (
                        <Space size={0}>
                          <Button type="link" size="small" onClick={() => setRule(r)}>
                            编辑
                          </Button>
                          {r.status === 'PENDING_APPROVAL' ? (
                            <>
                              <Confirm title="审批通过并启用订阅？" onConfirm={() => transition(r.id, 'approve')}>
                                通过
                              </Confirm>
                              <Confirm title="拒绝此订阅？" danger onConfirm={() => transition(r.id, 'reject')}>
                                拒绝
                              </Confirm>
                            </>
                          ) : (
                            r.status !== 'REJECTED' && (
                              <Confirm
                                title="确认变更订阅状态？"
                                onConfirm={() => transition(r.id, r.status === 'ACTIVE' ? 'pause' : 'resume')}
                              >
                                {r.status === 'ACTIVE' ? '暂停' : '恢复'}
                              </Confirm>
                            )
                          )}
                        </Space>
                      ),
                    },
                  ]}
                />
              </Section>
            ),
          },
        ]}
      />
      {consumer && (
        <ConsumerForm item={consumer === 'new' ? undefined : consumer} close={() => setConsumer(undefined)} />
      )}
      {rule && <SubscriptionForm item={rule === 'new' ? undefined : rule} close={() => setRule(undefined)} />}
      <OneTimeKey value={secret} close={() => setSecret(undefined)} />
    </>
  )
}
