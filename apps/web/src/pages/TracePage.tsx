import { useEffect, useState } from 'react'
import { Alert, Button, Collapse, Drawer, Empty, Modal, Select, Space, Tabs, Timeline, Tree } from 'antd'
import type { TreeProps } from 'antd'
import { BranchesOutlined, ClockCircleOutlined, HistoryOutlined, WarningOutlined } from '@ant-design/icons'
import { useSearchParams } from 'react-router-dom'
import { DomainError, type Delivery, type EventInstance, type RuntimeState, type Subscription, type TraceResponse } from '@hrmc/shared'
import { apiClient, apiMode, useRuntime } from '../api/client'
import { formatSubject, IdTag } from '../components/IdTag'
import { JsonCodeBlock } from '../components/JsonCodeBlock'
import { StatusBadge } from '../components/StatusBadge'
import { Confirm, DataTable, Heading, Section, opts, timeText, useAction } from '../components/ui'

type DataNode = NonNullable<TreeProps['treeData']>[number]

function Subject({ value }: { value?: string }) {
  const display = formatSubject(value)
  return <span title={value && value !== display ? value : undefined}>{display}</span>
}

function DeliveryRecipient({ delivery, state }: { delivery: Delivery; state: RuntimeState }) {
  const sub = state.subscriptions.find((item) => item.id === delivery.subscriptionId)
  const consumer = state.consumers.find((item) => item.code === delivery.consumerCode)
  return (
    <>
      <strong>{sub?.name ?? delivery.consumerCode}</strong>
      <span className="muted">{consumer?.name ?? delivery.consumerCode}</span>
    </>
  )
}

function DeliverySummary({ deliveries, compact = false }: { deliveries: Delivery[]; compact?: boolean }) {
  if (!deliveries.length) return compact ? null : <span className="muted">无匹配订阅</span>
  const counts = { DLQ: 0, FAILED: 0, PENDING: 0, RETRYING: 0, FILTERED_OUT: 0, DELIVERED: 0 }
  for (const d of deliveries) counts[d.deliveryStatus]++

  let status: Delivery['deliveryStatus']
  let detail: string
  if (counts.DLQ || counts.FAILED) {
    status = counts.DLQ ? 'DLQ' : 'FAILED'
    detail = `失败 ${counts.DLQ + counts.FAILED}/${deliveries.length}`
  } else if (counts.RETRYING || counts.PENDING) {
    status = counts.RETRYING ? 'RETRYING' : 'PENDING'
    detail = [
      counts.RETRYING && `重试中 ${counts.RETRYING}`,
      counts.PENDING && `待投递 ${counts.PENDING}`,
    ]
      .filter(Boolean)
      .join(' · ')
  } else if (counts.FILTERED_OUT === deliveries.length) {
    status = 'FILTERED_OUT'
    detail = `${counts.FILTERED_OUT} 个订阅`
  } else {
    status = 'DELIVERED'
    detail = counts.FILTERED_OUT
      ? `成功 ${counts.DELIVERED} · 过滤 ${counts.FILTERED_OUT}`
      : `${counts.DELIVERED} 个订阅`
  }
  if (compact) return <StatusBadge value={status} />
  return (
    <span className="delivery-summary">
      <StatusBadge value={status} />
      <span>{detail}</span>
    </span>
  )
}

function ResponseBody({ body }: { body: string }) {
  if (!body) return <span className="muted">无响应正文</span>
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed !== null && typeof parsed === 'object')
      return <JsonCodeBlock title="下游响应参数（JSON）" value={parsed} />
  } catch {
    // Plain text and incomplete JSON are displayed verbatim.
  }
  return <JsonCodeBlock title="下游响应内容" value={body} />
}

function DeliveryDetail({ delivery: d, subscription }: { delivery: Delivery; subscription?: Subscription }) {
  const act = useAction()
  return (
    <div className="delivery-detail">
      {['FAILED', 'DLQ'].includes(d.deliveryStatus) && (
        <Button size="small" onClick={() => act(() => apiClient.retry([d.id]), '投递已重试')}>
          立即重试
        </Button>
      )}
      {d.lastError && <Alert type="warning" message={d.lastError} />}
      {d.deliveredPayloadSnapshot ? (
        <JsonCodeBlock title="出站请求报文（CloudEvents）" value={d.deliveredPayloadSnapshot} />
      ) : d.deliveryStatus === 'FILTERED_OUT' && (
        <Alert
          type="info"
          message="过滤条件未命中，未触发出站投递。请对照上方入站事件参数核对。"
          description={subscription?.filterExpr && <>当前过滤表达式：<code>{subscription.filterExpr}</code></>}
        />
      )}
      <h4>投递尝试历史</h4>
      {d.attempts.length ? (
        <Timeline
          items={d.attempts.map((a) => ({
            color: a.httpStatus === 0 || a.httpStatus >= 400 ? 'red' : 'green',
            children: (
              <div className="delivery-attempt">
                <div className="trace-line">
                  <strong>#{a.attemptNo} · {a.httpStatus === 0 ? '请求异常' : `HTTP ${a.httpStatus}`}</strong>
                  <small className="muted">{a.latencyMs} ms · {timeText(a.attemptedAt)}</small>
                </div>
                <ResponseBody body={a.responseBody} />
              </div>
            ),
          }))}
        />
      ) : (
        <span className="muted">尚无投递尝试</span>
      )}
      <div className="delivery-ids">
        <IdTag label="投递单号" value={d.id} hint="本次面向该订阅的投递任务编号" />
      </div>
    </div>
  )
}

function TraceDetail({
  event,
  state: s,
  select,
  close,
}: {
  event: EventInstance
  state: RuntimeState
  select: (id: string) => void
  close: () => void
}) {
  const act = useAction()
  const definition = s.definitions.find((d) => d.eventType === event.eventType)
  const retentionDays = definition?.retentionDays ?? 7
  const expiresAt = new Date(Date.parse(event.receivedAt) + retentionDays * 86_400_000)
  const source = s.sources.find((src) => src.code === event.sourceCode)
  const chain = s.instances.filter((e) => e.traceId === event.traceId)
  const deliveries = s.deliveries.filter((d) => d.eventId === event.id)
  function node(e: EventInstance): DataNode {
    const nodeDeliveries = s.deliveries.filter((d) => d.eventId === e.id)
    const durations = nodeDeliveries.flatMap((d) => d.attempts.map((a) => a.latencyMs))
    return {
      key: e.id,
      title: (
        <div className="tree-title">
          <strong>{s.definitions.find((d) => d.eventType === e.eventType)?.name ?? e.eventType}</strong>
          <small>
            {s.sources.find((src) => src.code === e.sourceCode)?.name ?? e.sourceCode}
            {durations.length > 0 && ` · ${Math.max(...durations)} ms`}
          </small>
          <DeliverySummary deliveries={nodeDeliveries} compact />
          {e.subject && (
            <small>
              <Subject value={e.subject} />
            </small>
          )}
        </div>
      ),
      children: chain.filter((c) => c.parentId === e.id).map(node),
    }
  }
  return (
    <Drawer open width={820} title="事件链路详情" onClose={close}>
      <section className="trace-summary">
        <div className="trace-summary-head">
          <div className="trace-line">
            <h2>{definition?.name ?? event.eventType}</h2>
            {event.hopCount > 0 && <span className="derived-tag">派生 · 第 {event.hopCount} 跳</span>}
            <StatusBadge value={event.validationStatus} />
            {event.isReplay && <span className="replay-tag">重放</span>}
          </div>
          <Confirm
            title="重新路由并生成新事件实例？"
            onConfirm={() =>
              act(async () => {
                const [result] = await apiClient.replay([event.id])
                select(result.eventId)
              }, '单条重放已完成')
            }
          >
            单条重放
          </Confirm>
        </div>
        <dl className="trace-summary-grid">
          <div>
            <dt>事件来源</dt>
            <dd>
              {source?.name ?? event.sourceCode}
              {source && source.name !== event.sourceCode && <code>{event.sourceCode}</code>}
            </dd>
          </div>
          <div>
            <dt>业务主体</dt>
            <dd>
              <Subject value={event.subject} />
            </dd>
          </div>
          <div>
            <dt>接收时间</dt>
            <dd>{timeText(event.receivedAt)}</dd>
          </div>
          <div>
            <dt>事件类型</dt>
            <dd>
              <code>{event.eventType}</code>
            </dd>
          </div>
          <div>
            <dt>Schema 版本</dt>
            <dd>{event.schemaVersion}</dd>
          </div>
          <div>
            <dt>发生时间</dt>
            <dd>{timeText(event.occurredAt)}</dd>
          </div>
          <div>
            <dt>幂等键</dt>
            <dd>{event.idempotencyKey ? <code>{event.idempotencyKey}</code> : '—'}</dd>
          </div>
          <div>
            <dt>预计过期</dt>
            <dd>{expiresAt.toLocaleString('zh-CN', { hour12: false })}（保留 {retentionDays} 天）</dd>
          </div>
        </dl>
        <div className="trace-ids">
          <span>排障标识</span>
          <IdTag
            label="事件 ID"
            value={event.id}
            hint="单条事件唯一编号，用于下游对账或在 Playground 中作为 parentid"
          />
          <IdTag
            label="traceid"
            value={event.traceId}
            hint="整条多 Agent 因果链路的总编号，同链路所有派生事件共享"
          />
          {event.parentId && (
            <IdTag
              label="parentid"
              value={event.parentId}
              hint="直接触发当前事件的上游事件，点击跳转查看"
              onNavigate={() => select(event.parentId!)}
            />
          )}
          {event.replayedFromEventId && (
            <IdTag
              label="重放来源"
              value={event.replayedFromEventId}
              hint="本次重放对应的原始事件，点击跳转查看"
              onNavigate={() => select(event.replayedFromEventId!)}
            />
          )}
        </div>
      </section>
      <h3>入站事件参数</h3>
      <JsonCodeBlock title="入站事件参数（data）" value={event.data} />
      <h3>
        <BranchesOutlined /> 多 Agent 因果链路 <small>{chain.length} 个节点</small>
      </h3>
      <div className="tree-box">
        {chain.length === 1 && <p className="muted">单节点事件，无上下游派生</p>}
        <Tree
          blockNode
          showLine
          defaultExpandAll
          selectedKeys={[event.id]}
          onSelect={(keys) => keys.length && select(String(keys[0]))}
          treeData={chain.filter((e) => !chain.some((p) => p.id === e.parentId)).map(node)}
        />
      </div>
      <h3>
        投递明细 <small>{deliveries.length}</small>
      </h3>
      {deliveries.length ? (
        <Collapse
          key={event.id}
          defaultActiveKey={
            [...deliveries].sort(
              (a, b) => Number(b.deliveryStatus !== 'FILTERED_OUT') - Number(a.deliveryStatus !== 'FILTERED_OUT')
            )[0].id
          }
          items={deliveries.map((d) => ({
            key: d.id,
            label: (
              <div className="trace-line">
                <DeliveryRecipient delivery={d} state={s} />
                <StatusBadge value={d.deliveryStatus} />
              </div>
            ),
            children: <DeliveryDetail delivery={d} subscription={s.subscriptions.find((sub) => sub.id === d.subscriptionId)} />,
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
  const [selectedType, setEventType] = useState('')
  const eventType = selectedType || s.definitions[0]?.eventType || ''
  const [target, setTarget] = useState<string>()
  const [source, setSource] = useState<string>()
  const failed = s.deliveries.filter((d) => ['DLQ', 'FAILED'].includes(d.deliveryStatus))
  const selectedId = params.get('event')
  const [trace, setTrace] = useState<{ id: string; result?: TraceResponse }>()
  const [traceError, setTraceError] = useState('')
  useEffect(() => {
    let active = true
    setTraceError('')
    if (selectedId && apiMode === 'http') {
      apiClient.getTrace(selectedId).then(result => {
        if (active) setTrace({ id: selectedId, result })
      }).catch(error => {
        if (!active) return
        if (error instanceof DomainError && error.code === 'NOT_FOUND') setTrace({ id: selectedId })
        setTraceError(error instanceof Error ? error.message : '无法加载链路')
      })
    }
    return () => { active = false }
  }, [selectedId, s.deliveries])
  const detailState = trace && trace.id === selectedId
    ? { ...s, instances: trace.result?.instances ?? [], deliveries: trace.result?.deliveries ?? [] }
    : s
  const event = detailState.instances.find(e => e.id === selectedId)
  const history = s.instances.filter((e) => e.eventType === eventType && !e.isReplay)
  const choices = s.subscriptions.filter((sub) => sub.eventType === eventType && sub.status === 'ACTIVE')
  function select(id: string) {
    setParams({ tab, event: id })
  }
  return (
    <>
      <Heading
        title="链路追踪"
        description="沿因果链查看事件、实际出站快照与投递状态，重试失败投递。"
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
                  placeholder="搜索主体、traceid 或事件 ID"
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
                      title: '事件',
                      render: (_, e) => (
                        <div className="cell-label trace-cell">
                          <div className="trace-line">
                            <strong>
                              {s.definitions.find((d) => d.eventType === e.eventType)?.name ?? e.eventType}
                            </strong>
                            {e.hopCount > 0 && <span className="derived-tag">派生</span>}
                            {e.isReplay && <span className="replay-tag">重放</span>}
                          </div>
                          <IdTag value={e.id} hint="事件实例 ID：单条事件的唯一对账编号" />
                        </div>
                      ),
                    },
                    {
                      title: '来源与主体',
                      render: (_, e) => (
                        <div className="cell-label trace-cell">
                          <strong>{s.sources.find((src) => src.code === e.sourceCode)?.name ?? e.sourceCode}</strong>
                          <span className="muted">
                            <Subject value={e.subject} />
                          </span>
                        </div>
                      ),
                    },
                    {
                      title: '投递概况',
                      render: (_, e) => (
                        <DeliverySummary deliveries={s.deliveries.filter((d) => d.eventId === e.id)} />
                      ),
                    },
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
                      title: '订阅与消费者',
                      render: (_, d) => (
                        <div className="cell-label trace-cell">
                          <div className="trace-line">
                            <DeliveryRecipient delivery={d} state={s} />
                          </div>
                          <div className="trace-line">
                            <IdTag label="投递单号" value={d.id} hint="投递单 ID：用于定位本次推送与重试记录" />
                          </div>
                        </div>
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
                          <Button type="link" onClick={() => select(d.eventId)}>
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
      {traceError && <Alert type="error" message={traceError} />}
      {event && (
        <TraceDetail key={event.traceId} state={detailState} event={event} select={select} close={() => setParams({ tab })} />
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
        <p className="muted">匹配 {history.length} 条原始事件。每条将生成新的实例和投递记录。</p>
      </Modal>
    </>
  )
}
