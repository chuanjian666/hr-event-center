import type { MouseEvent } from 'react'
import { App, Tooltip } from 'antd'
import { CopyOutlined } from '@ant-design/icons'

export function formatShortId(value: string): string {
  if (value.length <= 16) return value
  const separator = value.indexOf('_')
  if (separator === -1) return value.slice(0, 6) + '…' + value.slice(-4)
  const payload = value.slice(separator + 1)
  if (payload.length <= 9) return value
  return value.slice(0, separator + 1) + payload.slice(0, 4) + '…' + payload.slice(-4)
}

export function formatSubject(subject?: string): string {
  if (!subject) return '—'
  if (subject.startsWith('emp:') && subject.length > 4) return '员工 ' + subject.slice(4)
  if (subject.startsWith('dept:') && subject.length > 5) return '部门 ' + subject.slice(5)
  return subject
}

interface IdTagProps {
  label?: string
  value: string
  hint?: string
  onNavigate?: () => void
}

export function IdTag({ label, value, hint, onNavigate }: IdTagProps) {
  const { message } = App.useApp()
  async function copy(e: MouseEvent<HTMLButtonElement>) {
    e.stopPropagation()
    try {
      await navigator.clipboard.writeText(value)
      void message.success((label ?? 'ID') + ' 已复制')
    } catch {
      void message.error('浏览器未授予剪贴板权限')
    }
  }

  const copyLabel = '复制' + (label ?? 'ID') + ' ' + value
  const content = (
    <>
      {label && <span className="id-tag-label">{label}</span>}
      <code>{formatShortId(value)}</code>
    </>
  )
  return (
    <Tooltip
      trigger={['hover', 'focus']}
      title={
        <div className="id-tag-tooltip">
          {hint && <span>{hint}</span>}
          <code>{value}</code>
          <small>{onNavigate ? '点击跳转 / 点击右侧图标复制' : '点击复制'}</small>
        </div>
      }
    >
      {onNavigate ? (
        <span className="id-tag is-link" data-full-id={value}>
          <button
            type="button"
            className="id-tag-link"
            aria-label={'跳转至' + (label ?? 'ID') + ' ' + value}
            onClick={(e) => {
              e.stopPropagation()
              onNavigate()
            }}
          >
            {content}
          </button>
          <button type="button" className="id-tag-copy" aria-label={copyLabel} onClick={copy}>
            <CopyOutlined />
          </button>
        </span>
      ) : (
        <button type="button" className="id-tag" data-full-id={value} aria-label={copyLabel} onClick={copy}>
          {content}
          <CopyOutlined className="id-tag-copy" />
        </button>
      )}
    </Tooltip>
  )
}
