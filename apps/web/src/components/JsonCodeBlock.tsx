import { App, Button } from 'antd'
import { CopyOutlined } from '@ant-design/icons'
import { pretty } from './ui'

export function JsonCodeBlock({ value, title = 'JSON' }: { value: unknown; title?: string }) {
  const { message } = App.useApp()
  const content = typeof value === 'string' ? value : pretty(value)
  return (
    <div className="code-block">
      <div>
        <span>{title}</span>
        <Button
          aria-label={'复制 ' + title}
          type="text"
          size="small"
          icon={<CopyOutlined />}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(content)
              void message.success('已复制')
            } catch {
              void message.error('浏览器未授予剪贴板权限')
            }
          }}
        />
      </div>
      <pre>{content}</pre>
    </div>
  )
}
