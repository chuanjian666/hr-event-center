import { App, Button, Drawer, Input } from 'antd'
import { CopyOutlined } from '@ant-design/icons'

export function OneTimeKey({ value, close }: { value?: string; close: () => void }) {
  const { message } = App.useApp()
  return (
    <Drawer title="一次性凭证" open={!!value} width={500} onClose={close} destroyOnClose>
      <p>请复制并保存完整凭证。关闭后仅显示前缀。</p>
      <Input.Password readOnly value={value} aria-label="一次性密钥" />
      <div className="inline-bar">
        <Button
          icon={<CopyOutlined />}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value ?? '')
              void message.success('完整凭证已复制')
            } catch {
              void message.error('请点击眼睛图标查看并手动复制')
            }
          }}
        >
          复制完整凭证
        </Button>
      </div>
    </Drawer>
  )
}
