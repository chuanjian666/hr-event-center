import type { JsonObject } from '@hrmc/shared'

export type Employee = {
  empId: string
  name: string
  departmentName: string
  hrbpId: string
  hireDate?: string
  email?: string
}

export type Onboarding = {
  milestone: 'DAY_1' | 'DAY_30' | 'DAY_90' | 'DAY_180'
  triggerDate: string
  employees: Employee[]
}

export type Followup = {
  empId: string
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH'
  reason: string
  hrbpId: string
}

export interface CloudEvent<T extends JsonObject = JsonObject> {
  specversion: '1.0'
  id: string
  type: string
  source: string
  traceid: string
  hopcount: number
  parentid?: string
  data: T
}

export interface Receipt {
  eventId: string
  deliveryId: string
  traceId: string
  consumerCode: string
  signatureVerified: true
  action: string
}
