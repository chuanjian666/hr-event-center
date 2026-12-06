import { object } from './plugins'
import type { EventDefinition, JsonObject, Schema } from './types'

const str = (description: string): Schema => ({ type: 'string', minLength: 1, description })
const date: Schema = { type: 'string', format: 'date', description: '业务日期' }

export function seedDefinition(
  time: string,
  eventType: string,
  name: string,
  category: string,
  description: string,
  sourceCode: string,
  jsonSchema: Schema,
  samplePayload: JsonObject
): EventDefinition {
  return {
    id: crypto.randomUUID(),
    eventType,
    name,
    description,
    category,
    sourceCode,
    maxHops: 5,
    dedupWindowSeconds: 86400,
    retentionDays: 7,
    status: 'ACTIVE',
    validationMode: 'STRICT',
    activeSchemaVersion: 'v1',
    versions: [
      {
        version: 'v1',
        jsonSchema,
        samplePayload,
        createdAt: time,
        changelog: '首次发布业务参数',
      },
    ],
  }
}

export function onboardingCatalog(time: string) {
  const employees = [
    {
      empId: 'E100234',
      name: '林悦',
      departmentName: '产品研发部',
      hireDate: '2026-06-08',
      hrbpId: 'BP021',
      email: 'lin.yue@example.test',
    },
    {
      empId: 'E100238',
      name: '陈舟',
      departmentName: '平台技术部',
      hireDate: '2026-06-08',
      hrbpId: 'BP033',
      email: 'chen.zhou@example.test',
    },
    {
      empId: 'E100241',
      name: '叶宁',
      departmentName: '客户成功部',
      hireDate: '2026-06-08',
      hrbpId: 'BP048',
      email: 'ye.ning@example.test',
    },
  ]
  const ec = seedDefinition(
    time,
    'ec.onboarding.milestone.reminder',
    '员工入职周期提醒',
    '入职管理',
    'EC 在入职 180 天管理周期内，按里程碑汇总员工名单，通知 HRBP 和协作 Agent。',
    'ec-core',
    object({
      milestone: { ...str('入职里程碑'), enum: ['DAY_1', 'DAY_30', 'DAY_90', 'DAY_180'] },
      triggerDate: date,
      employees: {
        type: 'array',
        description: '本次提醒员工',
        minItems: 1,
        items: object(
          {
            empId: str('员工编号'),
            name: str('员工姓名'),
            departmentName: str('所属部门'),
            hireDate: date,
            hrbpId: str('负责 HRBP'),
            email: { ...str('工作邮箱'), format: 'email' },
          },
          ['empId', 'name', 'departmentName', 'hrbpId']
        ),
      },
    }),
    { milestone: 'DAY_180', triggerDate: '2026-12-05', employees }
  )
  const latest = structuredClone(ec.versions[0])
  latest.version = 'v2'
  latest.jsonSchema.properties!.batchCode = str('可选的入职批次编号')
  latest.changelog = '新增可选入职批次编号 batchCode'
  ec.versions.push(latest)
  ec.activeSchemaVersion = 'v2'
  const followup = seedDefinition(
    time,
    'aira.probation.followup.created',
    '试用期跟进待办',
    'Agent 派生',
    'Aira 根据入职里程碑创建试用期跟进待办，由关怀督办 Agent 提醒负责人安排面谈。',
    'agent-aira',
    object({
      empId: str('员工编号'),
      riskLevel: { ...str('跟进紧急程度'), enum: ['LOW', 'MEDIUM', 'HIGH'] },
      reason: str('跟进原因'),
      hrbpId: str('负责 HRBP'),
    }),
    { empId: 'E100234', riskLevel: 'MEDIUM', reason: '入职满 90 天转正面谈待安排', hrbpId: 'BP021' }
  )
  return { ec, followup }
}
