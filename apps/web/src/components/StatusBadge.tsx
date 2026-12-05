const colors: Record<string, string> = {
  ACTIVE: 'green',
  ENABLED: 'green',
  DELIVERED: 'green',
  SUCCEEDED: 'green',
  VALID: 'green',
  AGENT: 'violet',
  MCP: 'violet',
  DIGEST: 'violet',
  WARN: 'amber',
  WARNED: 'amber',
  PENDING_APPROVAL: 'amber',
  PENDING: 'amber',
  PROCESSING: 'blue',
  REALTIME: 'blue',
  SERVICE: 'blue',
  SAAS: 'cyan',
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
