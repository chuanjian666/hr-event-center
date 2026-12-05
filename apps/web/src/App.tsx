import { useEffect, useState } from 'react'
import { Alert, Button, Drawer, Input, Modal, Popconfirm } from 'antd'
import {
  ApiOutlined,
  ApartmentOutlined,
  AppstoreOutlined,
  BranchesOutlined,
  CodeOutlined,
  DatabaseOutlined,
  ExperimentOutlined,
  KeyOutlined,
  MenuOutlined,
  ReloadOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  SwapOutlined,
} from '@ant-design/icons'
import { Link, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom'
import { apiClient, apiMode, refreshData, onAuthRequired, setAdminToken, useAdminAuthRequired, useConnectionError } from './api/client'
import { useAction } from './components/ui'
import { OverviewPage } from './pages/OverviewPage'
import { SourcesPage } from './pages/SourcesPage'
import { EventsPage } from './pages/EventsPage'
import { SubscriptionsPage } from './pages/SubscriptionsPage'
import { TracePage } from './pages/TracePage'
import { McpHubPage } from './pages/McpHubPage'

const mcpHubPath = apiMode === 'http' ? '/agent-hub' : '/mcp'
const links = [
  { to: '/', label: '运行总览', icon: <AppstoreOutlined /> },
  { to: '/sources', label: '事件源管理', icon: <ApiOutlined /> },
  { to: '/events', label: '事件目录', icon: <DatabaseOutlined /> },
  { to: '/subscriptions', label: '消费者与订阅', icon: <SwapOutlined /> },
  { to: '/traces', label: '链路追踪', icon: <BranchesOutlined /> },
  { to: mcpHubPath, label: 'MCP 接入中心', icon: <CodeOutlined /> },
]
export function App() {
  const [open, setOpen] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const [tokenPrompt, setTokenPrompt] = useState<'required' | 'manual' | null>(null)
  const [token, setToken] = useState('')
  const adminAuthRequired = useAdminAuthRequired()
  const connectionError = useConnectionError()
  useEffect(() => onAuthRequired(() => setTokenPrompt('required')), [])
  const location = useLocation()
  const act = useAction()
  function closeTokenPrompt(value: string | null) {
    if (value || tokenPrompt === 'required') setAdminToken(value)
    setToken('')
    setTokenPrompt(null)
    if (value && tokenPrompt === 'manual') void act(refreshData)
  }
  const sidebar = (
    <>
      <Link to="/" className="brand" onClick={() => setOpen(false)}>
        <b>
          <ApartmentOutlined />
        </b>
        <span>
          HR 事件中心<small>HR EVENT CENTER</small>
        </span>
      </Link>
      <div className="nav-group">工作空间</div>
      <nav>
        {links.map((l, i) => (
          <div key={l.to}>
            {i === 4 && <div className="nav-group second">运维与接入</div>}
            <NavLink end to={l.to} onClick={() => setOpen(false)}>
              {l.icon}
              {l.label}
            </NavLink>
          </div>
        ))}
      </nav>
      <div className="sidebar-foot">
        <span className="avatar">HR</span>
        <div>
          <strong>HR 管理工作台</strong>
          <small>{apiMode === 'http' ? '实时服务环境' : '本地演示环境'}</small>
        </div>
        <SafetyCertificateOutlined />
      </div>
    </>
  )
  return (
    <div className="app-shell">
      <aside className="sidebar">{sidebar}</aside>
      <Drawer
        open={open}
        placement="left"
        closable={false}
        onClose={() => setOpen(false)}
        width={226}
        styles={{ body: { padding: 0 } }}
      >
        <div className="mobile-sidebar">{sidebar}</div>
      </Drawer>
      <div className="workspace">
        <header className="topbar">
          <Button
            className="menu-toggle"
            icon={<MenuOutlined />}
            aria-label="打开导航"
            onClick={() => setOpen(true)}
          />
          <div className="crumb">
            <AppstoreOutlined /> 工作空间 <RightOutlined />{' '}
            <strong>{links.find((l) => l.to === location.pathname)?.label}</strong>
          </div>
          <span className="mode" title={apiMode === 'http' ? '实时服务 · PostgreSQL' : 'Mock 原型引擎（数据已持久化到本地）'}>
            <i />
            {apiMode === 'http' ? '实时服务 · PostgreSQL' : <>Mock 原型引擎<span> · 本地持久化</span></>}
          </span>
          <Link className="top-play" to="/events?tab=playground">
            <ExperimentOutlined /> Playground
          </Link>
          {apiMode === 'http' ? (
            <>
              {(adminAuthRequired || connectionError) && (
                <Button type="text" size="small" icon={<KeyOutlined />} onClick={() => setTokenPrompt('manual')}>Token</Button>
              )}
              <Button type="text" size="small" icon={<ReloadOutlined />} onClick={() => act(refreshData, '数据已刷新')}>刷新数据</Button>
            </>
          ) : <Popconfirm
            title="恢复全部初始演示数据？"
            description="本地新增记录和配置将被覆盖。"
            okText="重置"
            cancelText="取消"
            onConfirm={() =>
              act(async () => {
                await apiClient.reset()
                setEpoch((n) => n + 1)
              }, '演示数据已重置')
            }
          >
            <Button type="text" size="small" icon={<ReloadOutlined />}>
              重置演示数据
            </Button>
          </Popconfirm>}
        </header>
        <Modal title="管理员 Token" open={tokenPrompt !== null} okText="连接" cancelText="取消"
          okButtonProps={{ disabled: !token.trim() }}
          onCancel={() => closeTokenPrompt(null)}
          onOk={() => closeTokenPrompt(token.trim())}>
          <Input.Password aria-label="管理员 Token" value={token} onChange={e => setToken(e.target.value)} autoComplete="off" />
        </Modal>
        {connectionError && <Alert type="error" showIcon message={'无法同步服务数据 · ' + connectionError} />}
        <main key={epoch}>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/sources" element={<SourcesPage />} />
            <Route path="/events" element={<EventsPage />} />
            <Route path="/subscriptions" element={<SubscriptionsPage />} />
            <Route path="/traces" element={<TracePage />} />
            <Route path={mcpHubPath} element={<McpHubPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  )
}
