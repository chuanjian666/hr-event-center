import { useState, type ReactNode } from 'react'
import { App, Button, Empty, Input, Popconfirm, Select, Table, type TableProps } from 'antd'
import { SearchOutlined } from '@ant-design/icons'
import { DomainError, isObject, type JsonObject } from '@hrmc/shared'
import { statusLabel } from './StatusBadge'

export const opts = (values: readonly string[]) => values.map((value) => ({ value, label: value }))
export const labeledOpts = (values: readonly string[]) =>
  values.map((value) => ({ value, label: statusLabel(value) }))
export const required = [{ required: true, message: '请填写此项' }]
export const pretty = (value: unknown) => JSON.stringify(value, null, 2)
export const timeText = (value?: string) =>
  value
    ? new Date(value).toLocaleString('zh-CN', {
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
    : '—'
export function parseObject(raw: string): JsonObject {
  const data: unknown = JSON.parse(raw)
  if (!isObject(data)) throw new Error('请输入 JSON 对象')
  return data
}
export function errorText(error: unknown) {
  if (error instanceof DomainError)
    return error.code + ' · ' + error.message + (error.details ? ' ' + JSON.stringify(error.details) : '')
  return error instanceof Error ? error.message : String(error)
}
export function useAction() {
  const { message } = App.useApp()
  return async (action: () => Promise<unknown>, success?: string) => {
    try {
      await action()
      if (success) void message.success(success)
    } catch (error) {
      void message.error(errorText(error))
    }
  }
}
export function Heading({
  title,
  description,
  action,
}: {
  title: string
  description: string
  action?: ReactNode
}) {
  return (
    <header className="heading">
      <div>
        <h1>{title}</h1>
        <p>{description}</p>
      </div>
      {action}
    </header>
  )
}
export function Section({
  title,
  extra,
  children,
  className = '',
}: {
  title: ReactNode
  extra?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section className={'panel ' + className}>
      <div className="panel-head">
        <h2>{title}</h2>
        {extra}
      </div>
      {children}
    </section>
  )
}
export function Confirm({
  title,
  children,
  onConfirm,
  danger = false,
}: {
  title: string
  children: ReactNode
  onConfirm: () => void
  danger?: boolean
}) {
  return (
    <Popconfirm title={title} okText="确认" cancelText="取消" onConfirm={onConfirm}>
      <Button size="small" type="link" danger={danger}>
        {children}
      </Button>
    </Popconfirm>
  )
}
export function DataTable<T extends { id: string }>({
  rows,
  columns,
  placeholder = '搜索名称、编码或状态',
  filter,
  extra,
  rowSelection,
  pagination,
}: {
  rows: T[]
  columns: NonNullable<TableProps<T>['columns']>
  placeholder?: string
  filter?: { label: string; values: string[]; get: (row: T) => string }
  extra?: ReactNode
} & Partial<Pick<TableProps<T>, 'rowSelection' | 'pagination'>>) {
  const [query, setQuery] = useState('')
  const [selection, setSelection] = useState<string>()
  const visible = rows.filter(
    (row) =>
      JSON.stringify(row).toLowerCase().includes(query.trim().toLowerCase()) &&
      (!selection || selection === filter?.get(row))
  )
  return (
    <>
      <div className="toolbar">
        <Input
          allowClear
          prefix={<SearchOutlined />}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={placeholder}
        />
        {filter && (
          <Select
            allowClear
            placeholder={filter.label}
            value={selection}
            options={labeledOpts(filter.values)}
            onChange={setSelection}
            style={{ minWidth: 134 }}
          />
        )}
        <div className="toolbar-end">{extra}</div>
      </div>
      <Table<T>
        rowKey="id"
        size="middle"
        columns={columns}
        dataSource={visible}
        scroll={{ x: 'max-content' }}
        locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无匹配记录" /> }}
        rowSelection={rowSelection}
        pagination={pagination ?? { pageSize: 8, hideOnSinglePage: true, showSizeChanger: false }}
      />
    </>
  )
}
export function Label({ name, code }: { name: string; code?: string }) {
  return (
    <div className="cell-label">
      <strong>{name}</strong>
      {code && <small className="mono">{code}</small>}
    </div>
  )
}
