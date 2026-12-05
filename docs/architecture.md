# HR 消息/事件中心架构设计方案（v2 · 轻量化 & Agent-Native）

## 1. 背景与定位

### 1.1 业务场景与核心特征
本项目定位为 **HR 领域轻量化跨系统事件中心（HR Event Center）**，面向**内部业务系统**与**越来越多的 AI Agent 上下游应用**，具备以下核心特征：

- **数据量适中、重业务逻辑、追求极简运维**：HR 领域日均事件量在千级至十万级，远非超高吞吐日志流，因此**拒绝引入重型中间件集群**，追求单应用 + 单数据库即可稳定运行的轻量化架构。
- **多事件源接入（上游）**：
  - 内部业务系统：如 **EC 员工中心**（员工入职 180 天周期管理，在 D1/D30/D90/D180 等阶段触发提醒事件 + 人员列表等结构化参数）；
  - 外部协同平台：如 **飞书**（飞书审批状态变更、人事与组织架构变动事件）；
  - AI Agent 上游：如 **Aira** 等 Agent 在推理分析后产出的派生业务事件（如“入职异常风险预警”）；
  - 存量消息中间件：如外部已有 **Kafka Topic**（作为可选插件按需桥接，而非系统内部强依赖）；
  - 可扩展事件源：支持插件化扩展（钉钉、企微、定时任务、数据库变更等）。
- **多消费者按需订阅（下游）**：
  - **AI Agent 生态**：如 **Aira HR Agent** 订阅入职提醒后进行智能聚合与上下文补全再推送给 HRBP；未来培训、IT、督办、绩效等 Agent 按需订阅同一事件或派生事件；
  - **传统业务系统**：薪酬、考勤、权限等系统通过 Webhook / Kafka 消费事件。
- **可视化管理后台**：统一配置事件源、事件定义与参数 Schema、订阅规则（过滤/聚合/脱敏）、链路追踪与一键重放。

### 1.2 核心架构原则（为什么不采用 Novu 或重型 Kafka 底座）
1. **极简轻量（Zero Heavy Infra）**：
   - 不强依赖 Kafka、MongoDB、Redis 等多套基础设施；
   - **1 个应用服务 + 1 个 PostgreSQL** 即可完成事件存储、可靠异步队列（`SKIP LOCKED` / `pg-boss`）、延迟重试、窗口聚合（Digest）与全链路审计；
   - Kafka 仅作为可选的 **外部事件源 / 投递端插件**，需要桥接公司存量 Topic 时在页面开启即可。
2. **Agent-Native 与传统业务系统并重**：
   - 借鉴 **Novu** 的参数 JSON Schema 强校验与 Digest 聚合理念，以及 **Inngest** 的轻量事件驱动与 Agent 调度思路；
   - 既支持业务系统标准的 `HTTP API / Webhook / Kafka`，也原生内置 **MCP Server**、异步任务回调（兼容 **A2A**）、防 Agent 死循环保护与影子回放调试。

---

## 2. 总体架构

```mermaid
flowchart LR
    subgraph Upstream["上游事件生产方 (业务系统 / 协同平台 / Agent)"]
        EC["EC 员工中心<br/>(HTTP API)"]
        FS["飞书开放平台<br/>(长连接 WS / Webhook)"]
        AGENT_UP["上游 AI Agent<br/>(MCP Tool / HTTP)"]
        KF_EXT["外部 Kafka Topic<br/>(可选)"]
    end

    subgraph Core["HR Event Center（单体轻量化服务）"]
        subgraph Ingest["1. 接入层 (EventSource Plugins + MCP)"]
            S_HTTP["HTTP Push API"]
            S_MCP["内置 MCP Server<br/>(publish / catalog / query)"]
            S_FS["Feishu WS Plugin"]
            S_KF["Kafka Source Plugin (可选)"]
            NORM["CloudEvents 1.0 归一化<br/>Schema 校验 + 幂等 + 防循环检查"]
        end

        subgraph Storage["2. 单库持久化与轻量队列 (PostgreSQL)"]
            PG_META[("元数据表<br/>事件源 / Schema / 订阅")]
            PG_EVT[("事件与链路表<br/>JSONB Payload + 投递轨迹")]
            PG_Q[["轻量任务队列 (pg-boss)<br/>实时分发 / Digest 聚合 / 延迟重试 / DLQ"]]
        end

        subgraph Dispatch["3. 路由、聚合与投递层 (EventSink Plugins)"]
            ROUTER["订阅匹配 + CEL 过滤<br/>+ 敏感字段裁剪/脱敏"]
            DIGEST["Digest 聚合窗口<br/>(可选批量合并)"]
            K_WH["Webhook / A2A Sink<br/>(异步 202 + 回调回写)"]
            K_KF["Kafka Sink (可选)"]
            K_FS["Feishu Bot Sink"]
        end

        UI["4. 可视化管理后台 (React Web UI)"]
    end

    subgraph Downstream["下游消费方 (Agent / 业务系统)"]
        AIRA["Aira HR Agent<br/>(聚合推送给 HRBP)"]
        AGENT_DOWN["其他领域 Agent<br/>(IT / 培训 / 督办)"]
        BIZ["其他内部业务系统"]
    end

    EC --> S_HTTP
    AGENT_UP --> S_MCP
    FS --> S_FS
    KF_EXT -.可选.-> S_KF

    S_HTTP --> NORM
    S_MCP --> NORM
    S_FS --> NORM
    S_KF --> NORM

    NORM --> PG_EVT
    NORM --> PG_Q
    PG_Q --> ROUTER --> DIGEST

    DIGEST --> K_WH --> AIRA
    DIGEST --> K_WH --> AGENT_DOWN
    DIGEST --> K_WH --> BIZ
    DIGEST -.可选.-> K_KF --> BIZ
    DIGEST --> K_FS

    AIRA -.异步回调结果 / 派生新事件.-> S_HTTP
    UI <--> PG_META
    UI <--> PG_EVT
```

---

## 3. 核心数据模型与统一事件标准

### 3.1 核心领域 ER 模型

```mermaid
erDiagram
    EVENT_SOURCE ||--o{ EVENT_DEFINITION : "produces"
    EVENT_DEFINITION ||--|{ EVENT_SCHEMA_VERSION : "versions"
    EVENT_DEFINITION ||--o{ EVENT_SUBSCRIPTION : "subscribed by"
    EVENT_CONSUMER ||--o{ EVENT_SUBSCRIPTION : "owns"
    EVENT_DEFINITION ||--o{ EVENT_INSTANCE : "instantiates"
    EVENT_INSTANCE ||--o{ EVENT_DELIVERY : "delivers"
    EVENT_SUBSCRIPTION ||--o{ EVENT_DELIVERY : "targets"

    EVENT_SOURCE {
        string id PK
        string code UK "如 ec-core / feishu-hr / agent-aira"
        string name
        string source_kind "SYSTEM / SAAS / AGENT / MQ"
        string plugin_type "http_push / feishu_ws / kafka_consumer / mcp"
        jsonb config "加密凭证与连接配置"
        string status "ENABLED / DISABLED"
    }

    EVENT_DEFINITION {
        string id PK
        string event_type UK "如 ec.onboarding.milestone.reminder"
        string name "员工入职 180 天周期提醒"
        text description "详细语义描述（面向业务与 LLM/Agent）"
        string source_id FK
        string active_schema_version "v1"
        string validation_mode "STRICT / WARN / NONE"
        string status "DRAFT / ACTIVE / DEPRECATED"
    }

    EVENT_SCHEMA_VERSION {
        string id PK
        string event_id FK
        string version "v1 / v2"
        jsonb json_schema "标准 JSON Schema (Draft-07 / 2020-12)"
        jsonb sample_payload "示例报文（供调试与 Agent 参考）"
        string changelog
    }

    EVENT_CONSUMER {
        string id PK
        string code UK "如 agent-aira / agent-it / sys-payroll"
        string name
        string consumer_type "AGENT / SYSTEM / BOT"
        string owner
        string signing_secret "Webhook HMAC 密钥"
    }

    EVENT_SUBSCRIPTION {
        string id PK
        string consumer_id FK
        string event_id FK
        string sink_type "webhook / a2a / kafka / feishu_bot"
        jsonb sink_config "URL / Header / Auth / Topic"
        string filter_expr "CEL 过滤表达式（可选）"
        jsonb transform_rule "字段白名单裁剪 / 脱敏规则"
        string delivery_mode "REALTIME / DIGEST"
        jsonb digest_config "聚合窗口（如按 key 分组、每 10m 或定时 cron）"
        jsonb retry_policy "重试次数、退避、超时"
        boolean shadow_mode "影子模式（仅演练记录或发往测试环境）"
        string status "PENDING / ACTIVE / PAUSED"
    }

    EVENT_INSTANCE {
        string id PK "CloudEvents id"
        string event_type
        string source_code
        string correlation_id "全链路追踪 ID（跨多 Agent）"
        string causation_id "父事件 ID（谁触发了本事件）"
        int hop_count "当前传播跳数（防死循环）"
        string idempotency_key "业务幂等键"
        jsonb payload "完整事件体"
        timestamp occurred_at
        timestamp received_at
    }

    EVENT_DELIVERY {
        string id PK
        string event_instance_id FK
        string subscription_id FK
        string batch_id "Digest 聚合批次 ID（实时投递为空）"
        string delivery_status "PENDING / DELIVERED / RETRYING / FAILED / DLQ"
        string callback_status "NONE / PROCESSING / SUCCEEDED / FAILED (Agent 异步回写)"
        jsonb callback_summary "Agent 处理结果摘要（如已推送 3 位 HRBP）"
        int attempt_count
        int http_status
        text error_message
        int latency_ms
    }
```

### 3.2 统一事件信封（CloudEvents 1.0 + Agent 链路扩展）
所有事件源接入后均归一化为标准 CloudEvents 1.0 格式，并附加面向多 Agent 协同的链路属性（`correlationid`、`causationid`、`hopcount`）：

```json
{
  "specversion": "1.0",
  "id": "evt_01JFQ8X9K2M3N4P5Q6R7S8T9",
  "source": "ec-core",
  "type": "ec.onboarding.milestone.reminder",
  "subject": "onboarding-180d-20261205",
  "time": "2026-12-05T09:00:00+08:00",
  "datacontenttype": "application/json",
  "schemaversion": "v1",
  "correlationid": "corr_20261205_001",
  "causationid": null,
  "hopcount": 0,
  "idempotencykey": "ec:onboarding:reminder:2026-12-05:DAY_90",
  "data": {
    "milestone": "DAY_90",
    "triggerDate": "2026-12-05",
    "employees": [
      {
        "empId": "E100234",
        "name": "张三",
        "email": "zhangsan@company.com",
        "departmentName": "基础架构部",
        "hireDate": "2026-09-06",
        "hrbpId": "E000102",
        "mentorId": "E001245"
      }
    ]
  }
}
```

---

## 4. 典型业务与多 Agent 协同场景

### 场景 1：EC 入职 180 天提醒 → Aira 聚合推送 → 派生事件联动其他 Agent

```mermaid
sequenceDiagram
    participant EC as EC 员工中心
    participant MC as HR Event Center
    participant Aira as Aira (HR Agent)
    participant Care as 关怀/督办 Agent

    EC->>MC: 1. 发布事件 ec.onboarding.milestone.reminder (hop=0)
    MC->>MC: 2. 幂等校验 + JSON Schema 校验 + 落库入队
    MC-->>EC: 3. 返回 202 Accepted (eventId)

    MC->>Aira: 4. Webhook 推送 (含 X-Event-Id、回调 URL、HMAC 签名)
    Aira-->>MC: 5. 立即返回 202 Accepted（后台异步推理）

    Note over Aira: Aira 按 HRBP 维度聚合人员列表<br/>推送飞书卡片，并识别出 2 位试用期高风险员工

    Aira->>MC: 6. 回调结果 (SUCCEEDED: 已推送 3 位 HRBP)
    Aira->>MC: 7. 通过 MCP Tool 发布派生事件 aira.onboarding.risk.detected<br/>(携带同一 correlationId, causationId=evt_1, hop=1)

    MC->>Care: 8. 匹配订阅条件并推送给下游关怀 Agent
    Care-->>MC: 9. 202 Accepted → 异步跟进处理
```

### 场景 2：飞书审批/人事变动事件 → 多系统与 Agent 按需聚合消费
1. 管理台配置一个 `feishu_ws` 事件源（填写飞书 AppID/AppSecret 与订阅事件码），后台自动通过飞书官方长连接建立订阅，**无需暴露公网回调域名**。
2. 飞书推送 `approval_instance` 或 `contact.user.updated_v3` 后，插件自动归一化为标准事件（如 `feishu.hr.employee.changed`）。
3. **业务系统（如 EC/权限系统）**配置为 `REALTIME` 实时订阅；**汇总类 Agent** 可配置为 `DIGEST` 聚合订阅（例如每天 18:00 将当天所有部门异动合并为一个列表推送一次，显著节省 Token 并减少打扰）。

---

## 5. Agent-Native 专项设计

针对未来大量 Agent 作为上下游接入的需求，系统内置以下 5 项核心机制：

1. **防 Agent 死循环保护（Loop Guard）**
   - 强制追踪 `correlationId` / `causationId` / `hopCount`；
   - 每次由 Agent 派生的事件自动继承 `correlationId` 且 `hopCount + 1`，超过全局上限（默认 `maxHops = 5`）或检测到同一 `(correlationId, eventType, source)` 短时间循环触发时，直接熔断拦截并告警，避免多 Agent 互调烧毁 Token。
2. **原生内置 MCP Server（零胶水接入）**
   - 事件中心自带 Streamable HTTP / SSE 模式的 MCP Server，Agent（或 Agent 开发者）可直接挂载使用以下 Tools / Resources：
     - `list_event_catalog` / `get_event_schema(event_type)`：发现平台有哪些可用事件、业务含义、JSON Schema 与示例报文；
     - `publish_event(event_type, data, causation_id?)`：让上游 Agent 在推理过程中直接发布合规事件（中心负责 Schema 校验与扇出）；
     - `query_event_history(subject_or_keyword, limit)`：让下游 Agent 反查某员工或某流程近期发生过的关联事件，补充上下文记忆。
3. **订阅级聚合窗口（Digest / Batch）**
   - 每个订阅可独立选择 `REALTIME`（实时单条）或 `DIGEST`（按时间窗口如 5 分钟 / 每日固定时间 Cron，按指定分组键如 `hrbpId` 合并成 `events[]` 数组一次性投递），完美适配 Agent 批量归纳能力并降低 LLM 成本。
4. **异步投递 + 任务状态回写（Webhook / A2A 兼容）**
   - 下游 Agent 收到投递请求后只需在 `5s` 内返回 `202 Accepted`；
   - 投递请求头附带 `X-Callback-Url` 与短期回写 Token，Agent 完成长耗时推理后可回写处理状态（`SUCCEEDED` / `FAILED`）与结构化摘要，管理台可直观看到完整业务闭环（而非仅仅“HTTP 200 送达”）。
5. **HR 最小数据裁剪 + 影子订阅与一键重放**
   - 订阅侧支持配置字段白名单（Projection）与掩码脱敏，防止将敏感 HR 字段塞入无关 Agent 的 Prompt；
   - 支持**影子模式（Shadow Mode）**与**历史真实事件一键重放**，方便新 Agent 上线前用真实历史事件回归评测，无需等待 EC 定时任务再次触发。

---

## 6. 插件扩展规范（EventSource & EventSink）

新增事件源或投递端只需实现对应 TypeScript 接口并注册到插件注册表；前端管理台通过插件返回的 `configSchema`（JSON Schema）**自动渲染配置表单**，实现前后端零耦合扩展。

### 6.1 核心插件接口
```typescript
export interface EventSourcePlugin {
  readonly type: string;          // 如 "http_push" | "feishu_ws" | "kafka_consumer" | "mcp"
  readonly displayName: string;
  getConfigSchema(): JSONSchema;  // 驱动前端动态渲染配置表单
  testConnection(config: Record<string, unknown>): Promise<{ ok: boolean; message?: string }>;
  start(sourceId: string, config: Record<string, unknown>, emit: (event: NormalizedEventInput) => Promise<void>): Promise<void>;
  stop(sourceId: string): Promise<void>;
}

export interface EventSinkPlugin {
  readonly type: string;          // 如 "webhook" | "a2a" | "kafka_producer" | "feishu_bot"
  readonly displayName: string;
  getConfigSchema(): JSONSchema;
  deliver(payload: DeliveryPayload, sinkConfig: Record<string, unknown>): Promise<DeliveryResult>;
}
```

### 6.2 首期内置插件规划
| 方向 | 插件类型 | 适用对象 | 核心能力 |
| :--- | :--- | :--- | :--- |
| **EventSource** | `http_push` | EC 等内部业务系统 | AppKey / HMAC 鉴权、批量上报、幂等键 |
| **EventSource** | `mcp` | 上游 AI Agent | 通过内置 MCP `publish_event` 直接发布事件 |
| **EventSource** | `feishu_ws` | 飞书审批 / 人事变动 | 官方长连接 SDK（免公网域名）、事件类型映射与去重 |
| **EventSource** | `kafka_consumer` | 存量 Kafka Topic（可选） | 按需启用，JSONPath 提取标准事件体 |
| **EventSink** | `webhook` | Aira 等 Agent & 业务系统 | HMAC 签名、`X-Event-Id`、异步 202、回调 URL、指数退避重试 |
| **EventSink** | `feishu_bot` | 轻量直推通知 | 飞书机器人卡片消息下发 |
| **EventSink** | `kafka_producer` | 高吞吐业务系统（可选） | 转发至指定下游 Kafka Topic |

---

## 7. 可视化管理后台规划

1. **事件源管理**：配置与启停各类事件源（动态表单渲染、密钥加密存储、连通性测试、运行状态监控）。
2. **事件目录 & 参数 Schema**：
   - 可视化表单定义事件参数（支持对象、数组如 `employees[]`、枚举、字段语义描述）与 JSON Schema 源码双向切换；
   - Schema 版本管理与变更记录；
   - **Event Playground**：一键按 Schema 生成示例报文模拟发送，实时预览命中的订阅者及裁剪后的实际报文。
3. **消费者与订阅中心**：
   - 区分 `AGENT` / `SYSTEM` / `BOT` 管理消费方与密钥；
   - 配置订阅：选择事件 → 编写并在线试跑 **CEL 过滤表达式** → 配置字段裁剪/脱敏 → 选择 **实时 / Digest 聚合** → 配置投递目标与重试策略（支持开启影子模式）。
4. **全链路追踪与重放中心**：
   - 按 `correlationId` 展示跨系统、跨多 Agent 的**事件传播链路树**；
   - 查看每条订阅的投递状态 + **Agent 异步回写结果摘要**；
   - 死信队列（DLQ）排查、单条重试及按时间范围批量重放历史事件。

---

## 8. 推荐技术栈与轻量化部署

### 8.1 首选推荐：全栈 TypeScript（pnpm Monorepo）

在无强约束前提下，**全栈 TypeScript** 是本项目最契合、落地最快、运维最轻的技术栈：

| 模块 | 推荐选型 | 选型理由 |
| :--- | :--- | :--- |
| **语言与工程** | **TypeScript + pnpm Monorepo**（`apps/server` + `apps/web` + `packages/shared`） | 事件 Schema、插件类型、前后端 DTO 一处定义共享，消除跨语言胶水成本 |
| **后端框架** | **Fastify**（Node.js 22 LTS） | 高性能、原生内置 JSON Schema 校验与 OpenAPI 生成、插件体系清晰、内存占用极低 |
| **数据库与 ORM** | **PostgreSQL 16 + Drizzle ORM** | `JSONB` 完美存储事件 Payload 与 Schema；Drizzle 轻量无黑盒、强类型安全 |
| **轻量异步队列** | **`pg-boss`**（基于 PostgreSQL `SKIP LOCKED`） | **零 Redis / 零 Kafka 依赖**，单库搞定可靠队列、延迟重试、Cron 聚合窗口与死信处理 |
| **Schema 与过滤** | **`ajv`** + **`@marcbachmann/cel-js`** | 行业标准 JSON Schema 校验 + 零依赖安全 CEL 表达式过滤（无 `eval` 注入风险） |
| **Agent 协议** | **`@modelcontextprotocol/sdk`** | 官方 MCP TypeScript SDK，与 Fastify 同进程无缝暴露 Streamable HTTP MCP Server |
| **事件源 SDK** | **`@larksuiteoapi/node-sdk`**（飞书 `WSClient`）、**`kafkajs`**（可选插件） | 飞书官方原生支持长连接；`kafkajs` 纯 JS 无 C++ 编译依赖，Docker 镜像极小 |
| **前端管理台** | **React 18 + Vite + Ant Design 5 + `@rjsf/antd`** | `@rjsf/antd` 直接读取插件的 JSON Schema 自动生成配置表单；管理台交互成熟 |

> **备选说明**：
> - 若团队 **AI Agent（如 Aira）全员深度绑定 Python** 且希望后端统一维护，可选 **Python (FastAPI + SQLModel + PostgreSQL + `mcp`/`fastmcp` + `lark-oapi`) + React**；
> - 若企业生产环境强约束 Java，再考虑 **Spring Boot 3 + PostgreSQL + React**。

### 8.2 轻量化部署拓扑
- 生产环境通过单份 `docker-compose.yml`（或单 Pod + 托管 PG）即可部署：
  - `hr-event-center` 容器（后端 API + MCP Server + 插件运行时 + 静态托管前端页面，资源占用约 **0.5C 512MB**）；
  - `postgres` 容器（或复用企业已有 PostgreSQL 实例）。
- 整体资源开销不足 Novu 自部署方案的 1/6，且零额外中间件运维负担。

---

## 9. MVP 分阶段实施路线

- **Phase 1 · 极简闭环 MVP（1~2 周）**
  - 初始化 Monorepo 工程（Fastify + PostgreSQL + `pg-boss` + React/AntD）；
  - 实现核心链路：`HTTP Push Source` + 事件目录与 JSON Schema 校验 + 实时 `Webhook Sink`（签名、幂等、异步 202、指数重试、DLQ）；
  - 管理台完成：事件/参数配置、订阅管理、Event Playground 模拟发送、投递轨迹与手动重放；
  - **验收闭环**：EC 员工中心推送「入职 180 天提醒 + 人员列表」→ Aira Agent 订阅接收并回写处理状态。
- **Phase 2 · 多源插件化 + Agent-Native 增强（2 周）**
  - 落地 `EventSourcePlugin` 动态表单机制，内置 **飞书长连接（`feishu_ws`）** 与 **Kafka（`kafka_consumer` / `kafka_producer`）** 插件；
  - 上线 **内置 MCP Server**（`list_event_catalog` / `publish_event` / `query_event_history`）；
  - 上线 **CEL 条件过滤**、**敏感字段裁剪/脱敏**、**Digest 聚合窗口** 与 **Agent 防死循环保护**。
- **Phase 3 · 治理与可观测完善（持续演进）**
  - 跨 Agent 链路树视图、影子订阅与历史批量重放；
  - RBAC 权限与敏感事件订阅审批流；
  - 异常死信告警直推飞书运维群。
