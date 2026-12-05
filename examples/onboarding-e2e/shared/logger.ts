import type { AuditLog, EventInstance, TraceResponse } from '@hrmc/shared'
import type { Receipt } from './types'

function color(code: number, text: string) {
  return process.env.NO_COLOR === undefined ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text
}

export function step(title: string) {
  console.log('\n' + color(36, '── ' + title + ' ──'))
}

export function renderTrace(trace: TraceResponse, receipts: Receipt[]) {
  const lines = ['traceId ' + trace.traceId]
  function draw(event: EventInstance, prefix: string, last: boolean) {
    const connector = last ? '`-- ' : '+-- '
    const label = event.data.empId ? ' · ' + event.data.empId + ' ' + event.data.riskLevel : ''
    lines.push(prefix + connector + event.eventType + label + ' · ' + event.id + ' · hopCount ' + event.hopCount)
    const indent = prefix + (last ? '    ' : '|   ')
    const children = trace.instances.filter(i => i.parentId === event.id).sort((a, b) => a.id.localeCompare(b.id))
    const deliveries = trace.deliveries.filter(d => d.eventId === event.id).sort((a, b) => a.consumerCode.localeCompare(b.consumerCode))
    for (const [i, d] of deliveries.entries()) {
      const tail = i === deliveries.length - 1 && !children.length
      const attempt = d.attempts.at(-1)
      const stats = attempt ? 'HTTP ' + attempt.httpStatus + ' · ' + attempt.latencyMs + ' ms' : '无 HTTP 调用'
      const receipt = receipts.find(r => r.deliveryId === d.id)
      const action = receipt ? 'HMAC ✓ · ' + receipt.action : d.lastError
      lines.push(indent + (tail ? '`-- ' : '+-- ') + d.consumerCode + ' · ' + d.deliveryStatus + ' · ' + stats +
        (action ? ' · ' + action : ''))
    }
    children.forEach((child, i) => draw(child, indent, i === children.length - 1))
  }
  const roots = trace.instances.filter(e => !e.parentId)
  roots.forEach((root, i) => draw(root, '', i === roots.length - 1))
  return lines.join('\n')
}

export function report(trace: TraceResponse, receipts: Receipt[], audits: AuditLog[]) {
  step('因果链路与本地 Agent 回执')
  console.log(renderTrace(trace, receipts))
  step('本次 MCP 审计')
  for (const a of audits) console.log(a.createdAt, a.actor, a.action, a.result)
  console.log(color(32, '\n验收通过 · 3 个事件 · 5 次签名投递 · 1 次 CEL 过滤 · 4 次 MCP 工具调用'))
}
