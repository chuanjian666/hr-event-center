import { useState } from 'react'
import { Alert, Button, Checkbox, Collapse, Drawer, Empty, Modal, Select, Space, Tabs, Timeline, Tree } from 'antd'
import type { TreeProps } from 'antd'
type DataNode = NonNullable<TreeProps['treeData']>[number]
import { BranchesOutlined, ClockCircleOutlined, HistoryOutlined, WarningOutlined } from '@ant-design/icons'
import { useSearchParams } from 'react-router-dom'
import type { Delivery, EventInstance } from '@hrmc/shared'
import { apiClient, useRuntime } from '../api/client'
import { JsonCodeBlock } from '../components/JsonCodeBlock'
import { StatusBadge } from '../components/StatusBadge'
import { Confirm, DataTable, Heading, Label, Section, opts, timeText, useAction } from '../components/ui'

function DeliveryDetail({ delivery: d }: { delivery: Delivery }) {
  const act = useAction()
  return (
    <div className="delivery-detail">
      <div className="inline-bar">
        <StatusBadge value={d.deliveryMode} />
        {d.isShadow && <StatusBadge value="SHADOW" />}
        <span>Agent 回调</span>
        <StatusBadge value={d.callbackStatus} />
        {['FAILED', 'DLQ'].includes(d.deliveryStatus) && (
          <Button size="small" onClick={() => act(() => apiClient.retry([d.id]), '投递已重试')}>
            立即重试
          </Button>
        )}
      </div>
      <p className="mono">
        {d.id}
        {d.digestBatchId && ' · ' + d.digestBatchId}
      </p>
      {d.lastError && <Alert type="warning" message={d.lastError} />}
      {d.callbackSummary && (
        <JsonCodeBlock title={'Agent 回写摘要 · ' + timeText(d.callbackReceivedAt)} value={d.callbackSummary} />
      )}
      {d.deliveredPayloadSnapshot && <JsonCodeBlock title="实际出站报文快照" value={d.deliveredPayloadSnapshot} />}
      <h4>投递尝试历史</h4>
      {d.attempts.length ? (
        <Timeline
          items={d.attempts.map((a) => ({
            color: a.httpStatus >= 400 ? 'red' : 'green',
            children: (
              <div>
                <strong>
                  #{a.attemptNo} · HTTP {a.httpStatus}
                </strong>
                　{a.responseBody}
                <small className="muted">
                  　{a.latencyMs} ms · {timeText(a.attemptedAt)}
                </small>
              </div>
            ),
          }))}
        />
      ) : (
        <span className="muted">尚无投递尝试</span>
      )}
    </div>
  )
}
function TraceDetail({
  event,
  select,
  close,
}: {
  event: EventInstance
  select: (id: string) => void
  close: () => void
}) {
  const s = useRuntime()
  const act = useAction()
  const [shadow, setShadow] = useState(true)
  const chain = s.instances.filter((e) => e.correlationId === event.correlationId)
  const deliveries = s.deliveries.filter((d) => d.eventIds.includes(event.id))
  function node(e: EventInstance): DataNode {
    const durations = s.deliveries
      .filter((d) => d.eventIds.includes(e.id))
      .flatMap((d) => d.attempts.map((a) => a.latencyMs))
    return {
      key: e.id,
      title: (
        <div className="tree-title">
          <span className="hop">HOP {e.hopCount}</span>
          <strong>{s.definitions.find((d) => d.eventType === e.eventType)?.name}</strong>
          <small>
            {e.sourceCode} · {Math.max(0, ...durations)} ms
          </small>
          <code>{e.eventType}</code>
        </div>
      ),
      children: chain.filter((c) => c.causationId === e.id).map(node),
    }
  }
  return (
    <Drawer open width={820} title="事件链路详情" onClose={close}>
      <div className="trace-meta">
        <span>关联链路</span>
        <code>{event.correlationId}</code>
      </div>
      <h3>
        <BranchesOutlined /> 多 Agent 因果链路
      </h3>
      <div className="tree-box">
        <Tree
          blockNode
          showLine
          defaultExpandAll
          selectedKeys={[event.id]}
          onSelect={(keys) => keys.length && select(String(keys[0]))}
          treeData={chain.filter((e) => !chain.some((p) => p.id === e.causationId)).map(node)}
        />
      </div>
      <div className="trace-meta">
        <strong>{event.eventType}</strong>
        <code>{event.id}</code>
        <span>
          主体　{event.subject || '—'}　 ·　{timeText(event.receivedAt)}
        </span>
        {event.replayedFromEventId && (
          <span>
            重放来源　
            <button className="text-button" onClick={() => select(event.replayedFromEventId!)}>
              {event.replayedFromEventId}
            </button>
          </span>
        )}
      </div>
      <div className="inline-bar">
        <Checkbox checked={shadow} onChange={(e) => setShadow(e.target.checked)}>
          仅以影子模式重放
        </Checkbox>
        <Confirm
          title="重新路由并生成新事件实例？"
          onConfirm={() =>
            act(async () => {
              const [result] = await apiClient.replay([event.id], shadow)
              select(result.eventId)
            }, '单条重放已完成')
          }
        >
          单条重放
        </Confirm>
      </div>
      <h3>
        投递与 Agent 回调 <small>{deliveries.length}</small>
      </h3>
      {deliveries.length ? (
        <Collapse
          key={event.id}
          defaultActiveKey={
            [...deliveries].sort(
              (a, b) => Number(b.callbackStatus !== 'NONE') - Number(a.callbackStatus !== 'NONE')
            )[0].id
          }
          items={deliveries.map((d) => ({
            key: d.id,
            label: (
              <Space wrap>
                <strong>{s.subscriptions.find((sub) => sub.id === d.subscriptionId)?.name}</strong>
                <span className="mono">{d.consumerCode}</span>
                <StatusBadge value={d.deliveryStatus} />
                <StatusBadge value={d.callbackStatus} />
              </Space>
            ),
            children: <DeliveryDetail delivery={d} />,
          }))}
        />
      ) : (
        <Empty description="此事件没有投递记录" />
      )}
      {!!event.validationErrors.length && <JsonCodeBlock title="校验告警" value={event.validationErrors} />}
    </Drawer>
  )
}
export function TracePage() {
  const s = useRuntime()
  const [params, setParams] = useSearchParams()
  const tab = params.get('tab') === 'dlq' ? 'dlq' : 'instances'
  const act = useAction()
  const [selected, setSelected] = useState<string[]>([])
  const [bulk, setBulk] = useState(false)
  const [eventType, setEventType] = useState(s.definitions[0].eventType)
  const [target, setTarget] = useState<string>()
  const [source, setSource] = useState<string>()
  const [shadow, setShadow] = useState(true)
  const failed = s.deliveries.filter((d) => ['DLQ', 'FAILED'].includes(d.deliveryStatus))
  const event = s.instances.find((e) => e.id === params.get('event'))
  const history = s.instances.filter((e) => e.eventType === eventType && !e.isReplay)
  const choices = s.subscriptions.filter((sub) => sub.eventType === eventType && sub.status === 'ACTIVE')
  function select(id: string) {
    setParams({ tab, event: id })
  }
  return (
    <>
      <Heading
        title="链路追踪"
        description="沿因果链查看事件、实际出站快照和 Agent 回写，重试失败投递。"
        action={
          <Button icon={<HistoryOutlined />} onClick={() => setBulk(true)}>
            批量重放
          </Button>
        }
      />
      <Tabs
        activeKey={tab}
        onChange={(t) => setParams({ tab: t })}
        items={[
          {
            key: 'instances',
            label: (
              <>
                <BranchesOutlined /> 事件实例
              </>
            ),
            children: (
              <Section title="事件实例与传播链路">
                <DataTable
                  rows={s.instances.filter((e) => !source || e.sourceCode === source)}
                  filter={{
                    label: '全部事件类型',
                    values: s.definitions.map((d) => d.eventType),
                    get: (e) => e.eventType,
                  }}
                  placeholder="搜索主体、链路 ID 或事件 ID"
                  extra={
                    <Select
                      allowClear
                      placeholder="全部来源"
                      options={opts(s.sources.map((src) => src.code))}
                      value={source}
                      onChange={setSource}
                    />
                  }
                  columns={[
                    {
                      title: '事件 / 实例',
                      render: (_, e) => (
                        <Label
                          name={s.definitions.find((d) => d.eventType === e.eventType)?.name ?? e.eventType}
                          code={e.id}
                        />
                      ),
                    },
                    { title: '来源与主体', render: (_, e) => <Label name={e.sourceCode} code={e.subject} /> },
                    { title: '传播', render: (_, e) => <span className="hop">HOP {e.hopCount}</span> },
                    { title: '校验状态', render: (_, e) => <StatusBadge value={e.validationStatus} /> },
                    { title: '接收时间', render: (_, e) => timeText(e.receivedAt) },
                    {
                      title: '操作',
                      render: (_, e) => (
                        <Button type="link" onClick={() => select(e.id)}>
                          查看链路
                        </Button>
                      ),
                    },
                  ]}
                />
              </Section>
            ),
          },
          {
            key: 'dlq',
            label: (
              <>
                <WarningOutlined /> 死信队列（{failed.length}）
              </>
            ),
            children: (
              <Section title="失败投递与死信队列">
                <DataTable
                  rows={failed}
                  rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys.map(String)) }}
                  filter={{ label: '全部失败状态', values: ['DLQ', 'FAILED'], get: (d) => d.deliveryStatus }}
                  extra={
                    <Button
                      disabled={!selected.length}
                      onClick={() =>
                        act(async () => {
                          await apiClient.retry(selected)
                          setSelected([])
                        }, '批量重试已完成')
                      }
                    >
                      批量重试（{selected.length}）
                    </Button>
                  }
                  columns={[
                    {
                      title: '订阅 / 投递单',
                      render: (_, d) => (
                        <Label
                          name={s.subscriptions.find((sub) => sub.id === d.subscriptionId)?.name ?? d.consumerCode}
                          code={d.id}
                        />
                      ),
                    },
                    { title: '状态', render: (_, d) => <StatusBadge value={d.deliveryStatus} /> },
                    { title: 'HTTP', render: (_, d) => d.attempts.at(-1)?.httpStatus },
                    { title: '错误信息', dataIndex: 'lastError' },
                    { title: '尝试次数', render: (_, d) => d.attempts.length },
                    {
                      title: '操作',
                      render: (_, d) => (
                        <Space>
                          <Button type="link" onClick={() => select(d.eventIds[0])}>
                            查看链路
                          </Button>
                          <Button
                            size="small"
                            onClick={() =>
                              act(async () => {
                                await apiClient.retry([d.id])
                                setSelected((keys) => keys.filter((k) => k !== d.id))
                              }, '投递已重试')
                            }
                          >
                            立即重试
                          </Button>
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
      {event && (
        <TraceDetail key={event.correlationId} event={event} select={select} close={() => setParams({ tab })} />
      )}
      <Modal
        open={bulk}
        title={
          <>
            <ClockCircleOutlined /> 批量重放历史事件
          </>
        }
        okText={'确认重放 ' + history.length + ' 条'}
        okButtonProps={{ disabled: !history.length || !target }}
        onCancel={() => setBulk(false)}
        onOk={() =>
          act(async () => {
            await apiClient.replay(
              history.map((e) => e.id),
              shadow,
              target
            )
            setBulk(false)
            setParams({ tab: 'instances' })
          }, '历史事件已重放')
        }
      >
        <label>
          事件类型
          <Select
            value={eventType}
            options={s.definitions.map((d) => ({ value: d.eventType, label: d.name }))}
            onChange={(v) => {
              setEventType(v)
              setTarget(undefined)
            }}
          />
        </label>
        <label>
          目标订阅
          <Select
            placeholder="选择生效订阅"
            value={target}
            onChange={setTarget}
            options={choices.map((sub) => ({ value: sub.id, label: sub.name }))}
          />
        </label>
        <Checkbox checked={shadow} onChange={(e) => setShadow(e.target.checked)}>
          仅以影子模式重放
        </Checkbox>
        <p className="muted">匹配 {history.length} 条原始事件。每条将生成新的实例和投递记录。</p>
      </Modal>
    </>
  )
}
