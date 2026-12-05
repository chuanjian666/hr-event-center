import { useState } from 'react'
import { Button, Drawer, Popconfirm } from 'antd'
import {
  ApiOutlined,
  ApartmentOutlined,
  AppstoreOutlined,
  BranchesOutlined,
  CodeOutlined,
  DatabaseOutlined,
  ExperimentOutlined,
  MenuOutlined,
  ReloadOutlined,
  RightOutlined,
  SafetyCertificateOutlined,
  SwapOutlined,
} from '@ant-design/icons'
import { Link, Navigate, NavLink, Route, Routes, useLocation } from 'react-router-dom'
import { apiClient } from './api/client'
import { useAction } from './components/ui'
import { OverviewPage } from './pages/OverviewPage'
import { SourcesPage } from './pages/SourcesPage'
import { EventsPage } from './pages/EventsPage'
import { SubscriptionsPage } from './pages/SubscriptionsPage'
import { TracePage } from './pages/TracePage'
import { McpHubPage } from './pages/McpHubPage'

const links = [
  { to: '/', label: '运行总览', icon: <AppstoreOutlined /> },
  { to: '/sources', label: '事件源管理', icon: <ApiOutlined /> },
  { to: '/events', label: '事件目录', icon: <DatabaseOutlined /> },
  { to: '/subscriptions', label: '消费者与订阅', icon: <SwapOutlined /> },
  { to: '/traces', label: '链路追踪', icon: <BranchesOutlined /> },
  { to: '/mcp', label: 'MCP 接入中心', icon: <CodeOutlined /> },
]
export function App() {
  const [open, setOpen] = useState(false)
  const [epoch, setEpoch] = useState(0)
  const location = useLocation()
  const act = useAction()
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
          <small>本地演示环境</small>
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
          <span className="mode" title="Mock 原型引擎（数据已持久化到本地）">
            <i />
            Mock 原型引擎<span> · 本地持久化</span>
          </span>
          <Link className="top-play" to="/events?tab=playground">
            <ExperimentOutlined /> Playground
          </Link>
          <Popconfirm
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
          </Popconfirm>
        </header>
        <main key={epoch}>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/sources" element={<SourcesPage />} />
            <Route path="/events" element={<EventsPage />} />
            <Route path="/subscriptions" element={<SubscriptionsPage />} />
            <Route path="/traces" element={<TracePage />} />
            <Route path="/mcp" element={<McpHubPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  )
}
