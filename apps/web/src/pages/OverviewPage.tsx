import { useState } from 'react'
import { Button, Select } from 'antd'
import {
  ApiOutlined,
  ApartmentOutlined,
  ArrowRightOutlined,
  BankOutlined,
  BellOutlined,
  BranchesOutlined,
  CalendarOutlined,
  CheckCircleOutlined,
  CodeOutlined,
  DatabaseOutlined,
  ExperimentOutlined,
  NodeIndexOutlined,
  RobotOutlined,
  SendOutlined,
  WarningOutlined,
} from '@ant-design/icons'
import { Link, useNavigate } from 'react-router-dom'
import { useRuntime } from '../api/client'
import { DataTable, Heading, Label, Section, timeText } from '../components/ui'
import { StatusBadge, statusLabel } from '../components/StatusBadge'
import { eventTypes } from '../api/seedData'

export function OverviewPage() {
  const s = useRuntime()
  const navigate = useNavigate()
  const [range, setRange] = useState(24)
  const live = s.subscriptions.filter(
    (sub) =>
      sub.status === 'ACTIVE' && s.consumers.some((c) => c.code === sub.consumerCode && c.status === 'ACTIVE')
  )
  const agentCount = live.filter(
    (sub) => s.consumers.find((c) => c.code === sub.consumerCode)?.consumerType === 'AGENT'
  ).length
  const dlq = s.deliveries.filter((d) => d.deliveryStatus === 'DLQ' || d.deliveryStatus === 'FAILED').length
  const deliveries = s.deliveries.filter(
    (d) =>
      Date.parse(d.createdAt) >= Date.now() - 86400000 && ['DELIVERED', 'FAILED', 'DLQ'].includes(d.deliveryStatus)
  )
  const rate = deliveries.length
    ? ((deliveries.filter((d) => d.deliveryStatus === 'DELIVERED').length * 100) / deliveries.length).toFixed(1)
    : '—'
  const metrics = [
    {
      label: '活跃事件源',
      number: s.sources.filter((src) => src.status === 'ENABLED').length,
      detail: '共 ' + s.sources.length + ' 个接入源',
      icon: <ApiOutlined />,
      color: 'indigo',
      path: '/sources',
    },
    {
      label: '活跃事件定义',
      number: s.definitions.filter((e) => e.status === 'ACTIVE').length,
      detail: new Set(s.definitions.map((d) => d.category)).size + ' 个业务域',
      icon: <DatabaseOutlined />,
      color: 'blue',
      path: '/events',
    },
    {
      label: '生效订阅',
      number: live.length,
      detail:
        'Agent ' +
        agentCount +
        ' · 服务 ' +
        live.filter((sub) => s.consumers.find((c) => c.code === sub.consumerCode)?.consumerType === 'SERVICE')
          .length,
      icon: <BranchesOutlined />,
      color: 'violet',
      path: '/subscriptions?tab=rules',
    },
    {
      label: '24h 投递成功率',
      number: rate,
      unit: '%',
      detail: '已完成 ' + deliveries.length + ' 笔投递',
      icon: <CheckCircleOutlined />,
      color: 'green',
      path: '/traces',
    },
    {
      label: '待处理死信',
      number: dlq,
      detail: '查看死信队列',
      icon: <WarningOutlined />,
      color: 'amber',
      path: '/traces?tab=dlq',
    },
  ]
  const root = s.instances.find(
    (e) =>
      e.eventType === eventTypes.ec &&
      s.instances.some((child) => child.parentId === e.id && child.eventType === eventTypes.followup)
  )
  const child = root && s.instances.find((e) => e.parentId === root.id && e.eventType === eventTypes.followup)
  const aira = s.deliveries.find((d) => d.eventId === root?.id && d.consumerCode === 'agent-aira')
  const care = s.deliveries.find((d) => d.eventId === child?.id && d.consumerCode === 'agent-care')
  const nodes = [
    { title: 'EC 员工中心', code: 'ec-core', sub: '根事件 · HOP 0', icon: <BankOutlined />, color: 'blue' },
    {
      title: 'Aira HR Agent',
      code: 'agent-aira',
      sub: aira ? statusLabel(aira.deliveryStatus) : '未投递',
      icon: <RobotOutlined />,
      color: 'violet',
    },
    {
      title: '试用期跟进待办',
      code: eventTypes.followup,
      sub: '派生事件 · HOP 1',
      icon: <BranchesOutlined />,
      color: 'indigo',
    },
    {
      title: '关怀督办 Agent',
      code: 'agent-care',
      sub: care ? statusLabel(care.deliveryStatus) : '未投递',
      icon: <BellOutlined />,
      color: 'green',
    },
  ]
  return (
    <>
      <Heading
        title="运行总览"
        description="监控 HR 事件流转、订阅投递与 Agent 协作状态。"
        action={
          <span className="date">
            <CalendarOutlined />{' '}
            {new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })}
          </span>
        }
      />
      <div className="metrics">
        {metrics.map((m) => (
          <button key={m.label} className={'metric ' + m.color} onClick={() => navigate(m.path)}>
            <div>
              <span>{m.label}</span>
              <b className={'iconbox ' + m.color}>{m.icon}</b>
            </div>
            <strong>
              {m.number}
              <small>{m.unit}</small>
            </strong>
            <footer>
              {m.detail}
              {m.color === 'amber' && <ArrowRightOutlined />}
            </footer>
          </button>
        ))}
      </div>
      <div className="overview-middle">
        <Section
          title={
            <>
              <ApartmentOutlined /> 多 Agent 协作链路
            </>
          }
          extra={
            <Link to={'/traces?event=' + (root?.id ?? '')}>
              查看链路 <ArrowRightOutlined />
            </Link>
          }
        >
          <div className="flow-canvas">
            <div className="flow-caption">
              <span className="pulse" />
              入职 180 天 · 事件流转示例
            </div>
            <div className="flow-nodes">
              {nodes.map((n) => (
                <div className="flow-node" key={n.code}>
                  <b className={'iconbox ' + n.color}>{n.icon}</b>
                  <strong>{n.title}</strong>
                  <small>{n.code}</small>
                  <span>{n.sub}</span>
                </div>
              ))}
            </div>
          </div>
        </Section>
        <Section
          className="drill-card"
          title={
            <>
              <ExperimentOutlined /> 快捷演练
            </>
          }
        >
          <div className="drill-content">
            <div className="drill-art">
              <div />
              <b>
                <SendOutlined />
              </b>
              <i />
              <em />
            </div>
            <strong>模拟 EC 入职提醒</strong>
            <p>载入 DAY_90 示例，试跑校验与路由。</p>
            <Link to="/events?tab=playground&milestone=DAY_90">
              <Button type="primary" icon={<CodeOutlined />}>
                进入 Playground <ArrowRightOutlined />
              </Button>
            </Link>
          </div>
        </Section>
      </div>
      <Section
        title={
          <>
            <NodeIndexOutlined /> 近期事件流
          </>
        }
        extra={
          <Link to="/traces">
            全部事件 <ArrowRightOutlined />
          </Link>
        }
      >
        <DataTable
          rows={s.instances.filter((e) => Date.parse(e.receivedAt) > Date.now() - range * 3600000)}
          placeholder="搜索事件、来源或业务主体"
          pagination={{ pageSize: 5, showSizeChanger: false, hideOnSinglePage: true }}
          extra={
            <Select
              value={range}
              onChange={setRange}
              options={[
                { value: 24, label: '近 24 小时' },
                { value: 1, label: '近 1 小时' },
              ]}
            />
          }
          columns={[
            {
              title: '事件 / 类型',
              render: (_, e) => (
                <Label
                  name={s.definitions.find((d) => d.eventType === e.eventType)?.name ?? e.eventType}
                  code={e.eventType}
                />
              ),
            },
            { title: '来源', dataIndex: 'sourceCode', className: 'mono' },
            { title: '传播跳数', render: (_, e) => <span className="hop">HOP {e.hopCount}</span> },
            {
              title: '命中订阅',
              render: (_, e) =>
                s.deliveries.filter((d) => d.eventId === e.id && d.deliveryStatus !== 'FILTERED_OUT')
                  .length,
            },
            {
              title: '投递状态',
              render: (_, e) => {
                const ds = s.deliveries.filter(
                  (d) => d.eventId === e.id && d.deliveryStatus !== 'FILTERED_OUT'
                )
                if (!ds.length) return <StatusBadge value="NONE" label="无投递" />
                const status =
                  ds.find((d) => d.deliveryStatus === 'DLQ' || d.deliveryStatus === 'FAILED')?.deliveryStatus ??
                  ds.find((d) => d.deliveryStatus === 'PENDING' || d.deliveryStatus === 'RETRYING')
                    ?.deliveryStatus ??
                  ds[0].deliveryStatus
                return <StatusBadge value={status} />
              },
            },
            { title: '接收时间', render: (_, e) => timeText(e.receivedAt) },
            {
              title: '',
              render: (_, e) => (
                <Link to={'/traces?event=' + e.id}>
                  追踪 <ArrowRightOutlined />
                </Link>
              ),
            },
          ]}
        />
      </Section>
    </>
  )
}
