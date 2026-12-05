const colors: Record<string, string> = {
  ACTIVE: 'green',
  ENABLED: 'green',
  DELIVERED: 'green',
  SUCCEEDED: 'green',
  VALID: 'green',
  PUBLIC: 'green',
  AGENT: 'violet',
  MCP: 'violet',
  SHADOW: 'violet',
  DIGEST: 'violet',
  CONFIDENTIAL: 'amber',
  WARN: 'amber',
  WARNED: 'amber',
  PENDING_APPROVAL: 'amber',
  PENDING: 'amber',
  PROCESSING: 'blue',
  REALTIME: 'blue',
  SYSTEM: 'blue',
  INTERNAL: 'blue',
  SAAS: 'cyan',
  BOT: 'cyan',
  DLQ: 'red',
  FAILED: 'red',
  REJECTED: 'red',
  INVALID: 'red',
  ERROR: 'red',
  STRICT: 'blue',
}
export function StatusBadge({ value }: { value: string }) {
  return (
    <span className={'status ' + (colors[value] ?? 'gray')}>
      <i />
      {value}
    </span>
  )
}
