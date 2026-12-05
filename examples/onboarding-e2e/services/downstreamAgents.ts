import type { CloudEvent, Followup, Onboarding } from '../shared/types'

// These receipts are the agents' in-memory work orders for this demonstration.
export function allocateEquipment({ data }: CloudEvent<Onboarding>) {
  return data.employees.map(e => e.name + '（' + e.empId + '）分配电脑、工牌和 VPN 账号').join('；')
}

export function scheduleCare({ data }: CloudEvent<Followup>) {
  return '为 HRBP ' + data.hrbpId + ' 安排 ' + data.empId + ' 的入职关怀面谈'
}

export function assignMentor({ data }: CloudEvent<Followup>) {
  return '为 ' + data.empId + ' 分配技术导师并安排首次结对'
}
