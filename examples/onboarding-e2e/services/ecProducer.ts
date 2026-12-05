import { randomUUID } from 'node:crypto'
import type { PublishResult } from '@hrmc/shared'
import type { Onboarding } from '../shared/types'

export function firstDayBatch(): Onboarding {
  const triggerDate = new Date().toISOString().slice(0, 10)
  return { milestone: 'DAY_1', triggerDate, employees: [
    { empId: 'E200101', name: '林悦', departmentName: '产品研发部', hrbpId: 'BP021', hireDate: triggerDate },
    { empId: 'E200102', name: '陈舟', departmentName: '客户成功部', hrbpId: 'BP048', hireDate: triggerDate },
  ] }
}

export async function publishOnboarding(origin: string, apiKey: string, eventType: string, signal: AbortSignal) {
  const response = await fetch(new URL('/api/v1/events/publish', origin), {
    method: 'POST', signal,
    headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ eventType, subject: '新员工首日入职', data: firstDayBatch() }),
  })
  if (response.status !== 202) throw new Error('入职事件发布失败 · HTTP ' + response.status + ' ' + await response.text())
  return await response.json() as PublishResult
}
