const colors: Record<string, string> = {
  ACTIVE: 'green',
  ENABLED: 'green',
  DELIVERED: 'green',
  VALID: 'green',
  AGENT: 'violet',
  MCP: 'violet',
  WARN: 'amber',
  WARNED: 'amber',
  PENDING_APPROVAL: 'amber',
  PENDING: 'amber',
  SERVICE: 'blue',
  SAAS: 'cyan',
  DLQ: 'red',
  FAILED: 'red',
  REJECTED: 'red',
  INVALID: 'red',
  ERROR: 'red',
  STRICT: 'blue',
}
const labels: Record<string, string> = {
  ACTIVE: '生效中',
  ENABLED: '已启用',
  DISABLED: '已停用',
  SUSPENDED: '已停用',
  PAUSED: '已暂停',
  PENDING_APPROVAL: '待审批',
  REJECTED: '已拒绝',
  DRAFT: '草稿',
  DEPRECATED: '已废弃',
  ERROR: '异常',
  DELIVERED: '已投递',
  PENDING: '待投递',
  RETRYING: '重试中',
  FILTERED_OUT: '已过滤',
  FAILED: '投递失败',
  DLQ: '已入死信',
  VALID: '校验通过',
  WARNED: '校验告警',
  SKIPPED: '跳过校验',
  INVALID: '校验失败',
  STRICT: '严格校验',
  WARN: '仅告警',
  NONE: '不校验',
  AGENT: 'Agent',
  SERVICE: '服务',
  SAAS: 'SaaS',
}
export function statusLabel(value: string): string {
  return labels[value] ?? value
}
export function StatusBadge({ value, label }: { value: string; label?: string }) {
  return (
    <span className={'status ' + (colors[value] ?? 'gray')}>
      <i />
      {label ?? statusLabel(value)}
    </span>
  )
}
