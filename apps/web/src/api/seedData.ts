import {
  object,
  onboardingCatalog,
  seedDefinition,
  scopes,
  sourcePlugins,
  type Consumer,
  type EventSource,
  type JsonObject,
  type RuntimeState,
  type Schema,
  type Subscription,
} from '@hrmc/shared'

export const eventTypes = {
  ec: 'ec.onboarding.milestone.reminder',
  approval: 'feishu.approval.instance.changed',
  org: 'feishu.hr.employee.changed',
  followup: 'aira.probation.followup.created',
}
const str = (description: string): Schema => ({
  type: 'string',
  minLength: 1,
  description,
})
export const defaultRetry = { maxAttempts: 3, initialDelaySec: 10, backoffMultiplier: 3, timeoutMs: 8000 }
export function seedConfiguration(now: number): RuntimeState {
  const time = new Date(now).toISOString()
  function source(
    code: string,
    name: string,
    sourceKind: EventSource['sourceKind'],
    pluginType: EventSource['pluginType'],
    config: JsonObject
  ): EventSource {
    return {
      id: crypto.randomUUID(),
      code,
      name,
      sourceKind,
      pluginType,
      config,
      status: 'ENABLED',
      apiKeyPrefix: sourcePlugins[pluginType].mode === 'passive' ? 'hrmc_src_' + code.slice(0, 3) : undefined,
    }
  }
  const { ec, followup } = onboardingCatalog(time)
  const definitions = [
    ec,
    seedDefinition(
      time,
      eventTypes.approval,
      '飞书审批状态变更',
      '审批流程',
      '审批实例状态变更后，向人事协作方同步结果及申请人。',
      'feishu-hr',
      object({
        instanceId: str('审批实例'),
        applicant: str('申请人'),
        status: { ...str('审批状态'), enum: ['PENDING', 'APPROVED', 'REJECTED'] },
      }),
      { instanceId: 'APP-260812', applicant: '周晴', status: 'APPROVED' }
    ),
    seedDefinition(
      time,
      eventTypes.org,
      '飞书人事与组织异动',
      '组织人事',
      '员工转岗或组织调整后，实时同步到薪酬系统。',
      'feishu-hr',
      object({
        empId: str('员工编号'),
        departmentCode: str('新部门编码'),
        changeType: str('异动类型'),
        effectiveDate: { type: 'string', format: 'date', description: '业务日期' },
      }),
      { empId: 'E100234', departmentCode: 'DEPT-TECH', changeType: 'TRANSFER', effectiveDate: '2026-12-05' }
    ),
    followup,
  ]
  function consumer(
    code: string,
    name: string,
    ownerName: string,
    consumerType: Consumer['consumerType'],
    mcpScopes: Consumer['mcpScopes']
  ): Consumer {
    return {
      id: crypto.randomUUID(),
      code,
      name,
      ownerName,
      consumerType,
      mcpScopes,
      ownerContact: code + '@example.test',
      rateLimitPerMin: 120,
      status: 'ACTIVE',
      mcpKeyPrefix: consumerType === 'AGENT' ? 'hrmc_mcp_' + code.slice(-3) : undefined,
      signingSecretPrefix: 'sig_' + code.slice(-3),
    }
  }
  function subscription(
    id: string,
    name: string,
    consumerCode: string,
    eventType: string,
    overrides: Partial<Subscription> = {}
  ): Subscription {
    return {
      id,
      name,
      consumerCode,
      eventType,
      sinkType: 'webhook',
      sinkConfig: { url: 'https://' + consumerCode + '.example.test/events', method: 'POST' },
      filterExpr: '',
      retryPolicy: { ...defaultRetry },
      status: 'ACTIVE',
      ...overrides,
    }
  }
  return {
    sources: [
      source('ec-core', 'EC 员工中心', 'SERVICE', 'http_push', {}),
      source('feishu-hr', '飞书开放平台', 'SAAS', 'feishu_ws', {
        appId: 'cli_demo_hr',
        appSecret: '••••••••',
        subscribeEvents: ['approval_instance', 'contact.user.updated_v3'],
      }),
      source('agent-aira', 'Aira HR Agent', 'AGENT', 'mcp', {}),
    ],
    definitions,
    consumers: [
      consumer('agent-aira', 'Aira HR Agent', '许言', 'AGENT', [...scopes]),
      consumer('agent-it', 'IT 资产 Agent', '周屿', 'AGENT', ['catalog:read']),
      consumer('agent-care', '关怀督办 Agent', '宋青', 'AGENT', ['catalog:read']),
      consumer('sys-payroll', '薪酬系统', '蒋宁', 'SERVICE', []),
    ],
    subscriptions: [
      subscription('sub-aira', '入职里程碑分析', 'agent-aira', eventTypes.ec),
      subscription('sub-it', '首日设备准备', 'agent-it', eventTypes.ec, {
        filterExpr: "data.milestone == 'DAY_1'",
      }),
      subscription('sub-care', '试用期面谈跟进', 'agent-care', eventTypes.followup),
      subscription('sub-payroll', '部门薪酬异动同步', 'sys-payroll', eventTypes.org),
      subscription('sub-approval', '审批跟进', 'agent-care', eventTypes.approval, {
        status: 'PENDING_APPROVAL',
        sinkConfig: { url: 'https://agent-care.example.test/approvals', method: 'POST' },
      }),
    ],
    instances: [],
    deliveries: [],
    auditLogs: [],
  }
}
