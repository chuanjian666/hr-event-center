import {
  fieldSemantics,
  object,
  scopes,
  type Consumer,
  type EventDefinition,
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
export const followupCopy = {
  name: '试用期跟进待办',
  description: 'Aira 根据入职里程碑创建试用期跟进待办，由关怀督办 Agent 提醒负责人安排面谈。',
  reason: '入职满 90 天转正面谈待安排',
  subscription: '试用期面谈跟进',
}
const str = (description: string, pii = false): Schema => ({
  type: 'string',
  minLength: 1,
  description,
  ...(pii ? { 'x-pii': true } : {}),
})
const date: Schema = { type: 'string', format: 'date', description: '业务日期' }
export const defaultRetry = { maxAttempts: 3, initialDelaySec: 10, backoffMultiplier: 3, timeoutMs: 8000 }
export const defaultDigest = {
  windowType: 'INTERVAL' as const,
  intervalSeconds: 600,
  cron: '0 9 * * *',
  groupBy: 'data.departmentCode',
  maxBatchSize: 100,
}
export function seedConfiguration(now: number): RuntimeState {
  const time = new Date(now).toISOString()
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
      status: code.startsWith('kafka') ? 'DISABLED' : 'ENABLED',
      lastHealthCheckAt: time,
      apiKeyPrefix: ['http_push', 'mcp'].includes(pluginType) ? 'hrmc_src_' + code.slice(0, 3) : undefined,
    }
  }
  function definition(
    eventType: string,
    name: string,
    category: string,
    description: string,
    sourceCode: string,
    jsonSchema: Schema,
    samplePayload: JsonObject,
    sensitivityLevel: EventDefinition['sensitivityLevel'] = 'INTERNAL'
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
      status: 'ACTIVE',
      sensitivityLevel,
      validationMode: 'STRICT',
      activeSchemaVersion: 'v1',
      versions: [
        {
          version: 'v1',
          jsonSchema,
          fieldSemantics: fieldSemantics(jsonSchema),
          samplePayload,
          createdAt: time,
          changelog: '首次发布业务参数',
        },
      ],
    }
  }
  const ec = definition(
    eventTypes.ec,
    '员工入职周期提醒',
    'onboarding',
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
            name: str('员工姓名', true),
            departmentName: str('所属部门'),
            hireDate: date,
            hrbpId: str('负责 HRBP', true),
            email: { ...str('工作邮箱', true), format: 'email' },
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
  latest.fieldSemantics = fieldSemantics(latest.jsonSchema)
  latest.changelog = '新增可选入职批次编号 batchCode'
  ec.versions.push(latest)
  ec.activeSchemaVersion = 'v2'
  const definitions = [
    ec,
    definition(
      eventTypes.approval,
      '飞书审批状态变更',
      'approval',
      '审批实例状态变更后，向人事协作方同步结果及申请人。',
      'feishu-hr',
      object({
        instanceId: str('审批实例'),
        applicant: str('申请人', true),
        status: { ...str('审批状态'), enum: ['PENDING', 'APPROVED', 'REJECTED'] },
      }),
      { instanceId: 'APP-260812', applicant: '周晴', status: 'APPROVED' },
      'CONFIDENTIAL'
    ),
    definition(
      eventTypes.org,
      '飞书人事与组织异动',
      'org',
      '员工转岗或组织调整后，按部门聚合并同步到薪酬系统。',
      'feishu-hr',
      object({
        empId: str('员工编号'),
        departmentCode: str('新部门编码'),
        changeType: str('异动类型'),
        effectiveDate: date,
      }),
      { empId: 'E100234', departmentCode: 'DEPT-TECH', changeType: 'TRANSFER', effectiveDate: '2026-12-05' },
      'CONFIDENTIAL'
    ),
    definition(
      eventTypes.followup,
      followupCopy.name,
      'agent_derived',
      followupCopy.description,
      'agent-aira',
      object({
        empId: str('员工编号'),
        riskLevel: { ...str('跟进紧急程度'), enum: ['LOW', 'MEDIUM', 'HIGH'] },
        reason: str('跟进原因'),
        hrbpId: str('负责 HRBP', true),
      }),
      { empId: 'E100234', riskLevel: 'MEDIUM', reason: followupCopy.reason, hrbpId: 'BP021' },
      'CONFIDENTIAL'
    ),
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
      mcpKeyPrefix: 'hrmc_mcp_' + code.slice(-3),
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
      transformRule: { mode: 'NONE' },
      deliveryMode: 'REALTIME',
      retryPolicy: { ...defaultRetry },
      shadowMode: false,
      status: 'ACTIVE',
      ...overrides,
    }
  }
  return {
    sources: [
      source('ec-core', 'EC 员工中心', 'SYSTEM', 'http_push', { path: '/api/v1/events/publish' }),
      source('feishu-hr', '飞书开放平台', 'SAAS', 'feishu_ws', {
        appId: 'cli_demo_hr',
        appSecret: '••••••••',
        subscribeEvents: ['approval_instance', 'contact.user.updated_v3'],
      }),
      source('agent-aira', 'Aira 派生事件源', 'AGENT', 'mcp', { path: '/mcp' }),
      source('kafka-hr-legacy', '存量 HR 消息流', 'MQ', 'kafka_consumer', {
        brokers: ['kafka.example.test:9092'],
        topic: 'hr.legacy',
        groupId: 'hr-center',
        saslEnabled: false,
      }),
    ],
    definitions,
    consumers: [
      consumer('agent-aira', 'Aira HR Agent', '许言', 'AGENT', [...scopes]),
      consumer('agent-it', 'IT 资产 Agent', '周屿', 'AGENT', ['catalog:read', 'history:read']),
      consumer('agent-care', '关怀督办 Agent', '宋青', 'AGENT', [
        'catalog:read',
        'history:read',
        'delivery:callback',
      ]),
      consumer('sys-payroll', '薪酬系统', '蒋宁', 'SYSTEM', ['history:read']),
    ],
    subscriptions: [
      subscription('sub-aira', '入职里程碑分析', 'agent-aira', eventTypes.ec),
      subscription('sub-it', '首日设备准备', 'agent-it', eventTypes.ec, {
        filterExpr: "data.milestone == 'DAY_1'",
        transformRule: { mode: 'REDACT', redactFields: ['employees[].hrbpId', 'employees[].email'] },
      }),
      subscription('sub-care', followupCopy.subscription, 'agent-care', eventTypes.followup, {
        transformRule: { mode: 'REDACT', redactFields: ['hrbpId'] },
      }),
      subscription('sub-payroll', '部门薪酬异动汇总', 'sys-payroll', eventTypes.org, {
        sinkType: 'kafka_producer',
        sinkConfig: { brokers: ['payroll.example.test:9092'], topic: 'hr.payroll' },
        deliveryMode: 'DIGEST',
        digestConfig: { ...defaultDigest },
      }),
      subscription('sub-approval', '审批跟进试运行', 'agent-care', eventTypes.approval, {
        status: 'PENDING_APPROVAL',
        shadowMode: true,
        sinkType: 'feishu_bot',
        sinkConfig: { webhookUrl: 'https://bot.example.test/hr' },
      }),
    ],
    instances: [],
    deliveries: [],
    batches: [],
    auditLogs: [],
  }
}
