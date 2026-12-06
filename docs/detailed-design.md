# HR 事件中心详细设计文档（v2.1 · DDL · OpenAPI · MCP）

> 配套架构文档：[architecture.md](./architecture.md)  
> 适用技术栈：TypeScript (Fastify) + PostgreSQL 16 + `pg-boss` + React 18 (AntD) + `@modelcontextprotocol/sdk`  
> 当前范围聚焦：定位为纯粹的事件总线与路由中心，仅关注事件契约、路由扇出与投递送达状态；事件源内置 **HTTP Push / 飞书长连接 / MCP**（Kafka 暂不实现）；每个命中的订阅通过 **HTTP Webhook** 实时接收单条事件；MCP 仅面向 `AGENT` 开放 `catalog:read` 与 `event:publish`；暂不做订阅级 Digest 窗口聚合、事件敏感等级、字段脱敏裁剪、灰度影子模式、Agent 异步结果回调及面向消费者的历史查询接口。

---

## 一、PostgreSQL 16 数据库 DDL 设计

### 1.1 设计说明
- **单库承载**：业务元数据、事件实体（`JSONB`）与投递轨迹均存于 `public` schema；轻量异步队列由 `pg-boss` 自动管理于独立的 `pgboss` schema，零外部队列依赖。
- **敏感配置隔离**：所有连接密钥/Token 均分为 `*_public`（明文 `JSONB`，供列表展示和检索）与 `*_encrypted`（应用层 AES-256-GCM 加密密文），避免凭证泄露。
- **ID 规范**：核心配置表使用 `UUID`；高频追踪对象（事件实例、投递单）使用带业务前缀的 **ULID**（如 `evt_01J...`、`dlv_01J...`），兼具全局唯一、时间有序与排障可读性。

### 1.2 完整建表 SQL

```sql
-- 启用常用扩展
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 通用 updated_at 自动更新触发器
CREATE OR REPLACE FUNCTION set_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ============================================================================
-- 1. 事件源配置表 (event_sources)
-- 涵盖业务系统(EC)、外部协同(飞书)、上游Agent(Aira)
-- ============================================================================
CREATE TABLE event_sources (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                          VARCHAR(64) NOT NULL UNIQUE,          -- 如 ec-core / feishu-hr / agent-aira
  name                          VARCHAR(128) NOT NULL,
  description                   TEXT NOT NULL DEFAULT '',
  source_kind                   VARCHAR(24) NOT NULL
                                CHECK (source_kind IN ('SERVICE', 'SAAS', 'AGENT')),
  plugin_type                   VARCHAR(64) NOT NULL,                 -- http_push / mcp / feishu_ws
  config_public                 JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 非敏感配置（如订阅事件列表）
  config_encrypted              TEXT,                                 -- AES-256-GCM 加密后的敏感配置（appSecret等）
  api_key_hash                  VARCHAR(128),                         -- SHA-256 哈希，用于 http_push / mcp 鉴权
  api_key_prefix                VARCHAR(16),                          -- 脱敏展示前缀，如 hrmc_src_a1b2
  inbound_signing_secret_enc    TEXT,                                 -- 可选：入站 Webhook 验签密钥（加密）
  status                        VARCHAR(24) NOT NULL DEFAULT 'ENABLED'
                                CHECK (status IN ('ENABLED', 'DISABLED', 'ERROR')),
  last_error                    TEXT,
  created_by                    VARCHAR(64) NOT NULL DEFAULT 'system',
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_event_sources_plugin_status ON event_sources (plugin_type, status);
CREATE TRIGGER trg_event_sources_updated_at BEFORE UPDATE ON event_sources
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 2. 事件目录/定义表 (event_definitions)
-- ============================================================================
CREATE TABLE event_definitions (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type                    VARCHAR(128) NOT NULL UNIQUE,         -- 领域驱动命名 <域>.[<子域>.]<实体>.<过去分词>，如 hr.onboarding.milestone.reached
  name                          VARCHAR(128) NOT NULL,                -- 中文名：员工入职周期提醒
  description                   TEXT NOT NULL DEFAULT '',             -- 详细业务语义（供管理台与 LLM/Agent 理解）
  category                      VARCHAR(64) NOT NULL,                 -- 自由业务域标签（支持中文），如 入职管理 / 审批流程 / 组织人事 / Agent 派生
  source_id                     UUID REFERENCES event_sources(id) ON DELETE RESTRICT, -- 主归属事件源（可空表示允许跨源发布）
  active_schema_version         VARCHAR(32) NOT NULL DEFAULT 'v1',
  validation_mode               VARCHAR(16) NOT NULL DEFAULT 'STRICT'
                                CHECK (validation_mode IN ('STRICT', 'WARN', 'NONE')),
  dedup_window_seconds          INT NOT NULL DEFAULT 86400 CHECK (dedup_window_seconds >= 0),
  max_hops                      INT NOT NULL DEFAULT 5 CHECK (max_hops BETWEEN 1 AND 20),
  status                        VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
                                CHECK (status IN ('DRAFT', 'ACTIVE', 'DEPRECATED')),
  created_by                    VARCHAR(64) NOT NULL DEFAULT 'system',
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_event_definitions_category_status ON event_definitions (category, status);
CREATE INDEX idx_event_definitions_source_id ON event_definitions (source_id);
CREATE TRIGGER trg_event_definitions_updated_at BEFORE UPDATE ON event_definitions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 3. 事件参数 Schema 版本表 (event_schema_versions)
-- ============================================================================
CREATE TABLE event_schema_versions (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id                      UUID NOT NULL REFERENCES event_definitions(id) ON DELETE CASCADE,
  version                       VARCHAR(32) NOT NULL,                 -- v1, v2 ...
  json_schema                   JSONB NOT NULL,                       -- 标准 JSON Schema (Draft-07 / 2020-12)
  sample_payload                JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 示例报文（Playground 与 Agent 文档）
  changelog                     TEXT NOT NULL DEFAULT '',
  created_by                    VARCHAR(64) NOT NULL DEFAULT 'system',
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (event_id, version)
);

-- ============================================================================
-- 4. 消费者 / Agent 注册表 (event_consumers)
-- ============================================================================
CREATE TABLE event_consumers (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                          VARCHAR(64) NOT NULL UNIQUE,          -- 如 agent-aira / agent-it / sys-payroll
  name                          VARCHAR(128) NOT NULL,
  description                   TEXT NOT NULL DEFAULT '',
  consumer_type                 VARCHAR(24) NOT NULL
                                CHECK (consumer_type IN ('AGENT', 'SERVICE')),
  owner_name                    VARCHAR(64) NOT NULL DEFAULT '',
  owner_contact                 VARCHAR(128) NOT NULL DEFAULT '',     -- 飞书邮箱或 open_id
  signing_secret_encrypted      TEXT NOT NULL,                        -- 出站 Webhook HMAC-SHA256 签名密钥
  mcp_api_key_hash              VARCHAR(128),                         -- 仅 AGENT 类型：调用内置 MCP Server 的凭证哈希
  mcp_api_key_prefix            VARCHAR(16),                          -- 仅 AGENT 类型
  mcp_scopes                    TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[], -- 仅 AGENT 类型：catalog:read / event:publish
  rate_limit_per_min            INT NOT NULL DEFAULT 120 CHECK (rate_limit_per_min > 0),
  status                        VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
                                CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_event_consumers_type_status ON event_consumers (consumer_type, status);
CREATE TRIGGER trg_event_consumers_updated_at BEFORE UPDATE ON event_consumers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 5. 事件订阅与路由规则表 (event_subscriptions)
-- ============================================================================
CREATE TABLE event_subscriptions (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  consumer_id                   UUID NOT NULL REFERENCES event_consumers(id) ON DELETE CASCADE,
  event_id                      UUID NOT NULL REFERENCES event_definitions(id) ON DELETE CASCADE,
  name                          VARCHAR(128) NOT NULL,
  description                   TEXT NOT NULL DEFAULT '',
  sink_type                     VARCHAR(64) NOT NULL DEFAULT 'webhook'
                                CHECK (sink_type IN ('webhook')),     -- 当前阶段仅启用 HTTP Webhook
  sink_config_public            JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 如 {"url": "https://aira.internal/events", "method": "POST", "timeout": 8000}
  sink_config_encrypted         TEXT,                                 -- 如自定义 Authorization Header / Token
  filter_expr                   TEXT,                                 -- CEL 过滤表达式，如 data.milestone == 'DAY_1'
  retry_policy                  JSONB NOT NULL DEFAULT '{"maxAttempts":5,"initialDelaySec":10,"backoffMultiplier":3,"timeoutMs":8000}'::jsonb,
  status                        VARCHAR(24) NOT NULL DEFAULT 'ACTIVE'
                                CHECK (status IN ('PENDING_APPROVAL', 'ACTIVE', 'PAUSED', 'REJECTED')),
  approved_by                   VARCHAR(64),
  approved_at                   TIMESTAMPTZ,
  created_by                    VARCHAR(64) NOT NULL DEFAULT 'system',
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_subscriptions_event_active ON event_subscriptions (event_id) WHERE status = 'ACTIVE';
CREATE INDEX idx_subscriptions_consumer ON event_subscriptions (consumer_id, status);
CREATE TRIGGER trg_event_subscriptions_updated_at BEFORE UPDATE ON event_subscriptions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 6. 事件实例表 (event_instances)
-- 存储归一化后的事件正文、多 Agent 传播链路与幂等键
-- ============================================================================
CREATE TABLE event_instances (
  id                            VARCHAR(64) PRIMARY KEY,              -- evt_<ULID> (CloudEvents id)
  event_id                      UUID NOT NULL REFERENCES event_definitions(id),
  event_type                    VARCHAR(128) NOT NULL,
  schema_version                VARCHAR(32) NOT NULL,
  source_id                     UUID NOT NULL REFERENCES event_sources(id),
  source_code                   VARCHAR(64) NOT NULL,
  subject                       VARCHAR(255),                         -- 业务主体标识，如 emp:E100234 / batch:20261205
  trace_id                      VARCHAR(64) NOT NULL,                 -- 全链路追踪 ID
  parent_id                     VARCHAR(64) REFERENCES event_instances(id), -- 父事件 ID（根事件为 NULL）
  hop_count                     INT NOT NULL DEFAULT 0 CHECK (hop_count >= 0),
  idempotency_key               VARCHAR(255),
  payload                       JSONB NOT NULL,                       -- CloudEvents data
  extensions                    JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 其他 CloudEvents 扩展属性
  validation_status             VARCHAR(16) NOT NULL DEFAULT 'VALID'
                                CHECK (validation_status IN ('VALID', 'WARNED', 'SKIPPED')),
  validation_errors             JSONB,
  is_replay                     BOOLEAN NOT NULL DEFAULT FALSE,
  replayed_from_event_id        VARCHAR(64) REFERENCES event_instances(id),
  occurred_at                   TIMESTAMPTZ NOT NULL,
  received_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 幂等唯一约束（同一事件源 + 事件类型下幂等键唯一）
CREATE UNIQUE INDEX uq_event_instances_idempotency
  ON event_instances (source_code, event_type, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND is_replay = FALSE;

CREATE INDEX idx_event_instances_type_received ON event_instances (event_type, received_at DESC);
CREATE INDEX idx_event_instances_trace ON event_instances (trace_id, received_at ASC);
CREATE INDEX idx_event_instances_subject ON event_instances (subject, received_at DESC) WHERE subject IS NOT NULL;
CREATE INDEX idx_event_instances_payload_gin ON event_instances USING GIN (payload jsonb_path_ops);

-- ============================================================================
-- 7. 订阅投递单表 (event_deliveries) & 单次尝试明细表 (event_delivery_attempts)
-- ============================================================================
CREATE TABLE event_deliveries (
  id                            VARCHAR(64) PRIMARY KEY,              -- dlv_<ULID>
  subscription_id               UUID NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  event_instance_id             VARCHAR(64) NOT NULL REFERENCES event_instances(id) ON DELETE CASCADE,
  delivery_status               VARCHAR(24) NOT NULL DEFAULT 'PENDING'
                                CHECK (delivery_status IN ('PENDING', 'FILTERED_OUT', 'DELIVERED', 'RETRYING', 'FAILED', 'DLQ')),
  delivered_payload_snapshot    JSONB,                                -- 实际出站报文快照（用于排障审计）
  attempt_count                 INT NOT NULL DEFAULT 0,
  max_attempts                  INT NOT NULL DEFAULT 5,
  next_retry_at                 TIMESTAMPTZ,
  last_http_status              INT,
  last_error                    TEXT,
  last_latency_ms               INT,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_deliveries_event ON event_deliveries (event_instance_id);
CREATE INDEX idx_deliveries_sub_status ON event_deliveries (subscription_id, delivery_status, created_at DESC);
CREATE INDEX idx_deliveries_dlq ON event_deliveries (created_at DESC) WHERE delivery_status = 'DLQ';
CREATE TRIGGER trg_event_deliveries_updated_at BEFORE UPDATE ON event_deliveries
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE event_delivery_attempts (
  id                            BIGSERIAL PRIMARY KEY,
  delivery_id                   VARCHAR(64) NOT NULL REFERENCES event_deliveries(id) ON DELETE CASCADE,
  attempt_no                    INT NOT NULL,
  http_status                   INT,
  response_body                 TEXT,                                 -- 截断保留前 4KB
  error_message                 TEXT,
  latency_ms                    INT NOT NULL DEFAULT 0,
  attempted_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_delivery_attempts_delivery ON event_delivery_attempts (delivery_id, attempt_no);

-- ============================================================================
-- 8. 管理后台审计日志表 (audit_logs)
-- ============================================================================
CREATE TABLE audit_logs (
  id                            BIGSERIAL PRIMARY KEY,
  actor                         VARCHAR(128) NOT NULL,
  action                        VARCHAR(64) NOT NULL,                 -- CREATE_EVENT / APPROVE_SUBSCRIPTION / REPLAY_EVENTS ...
  resource_type                 VARCHAR(64) NOT NULL,
  resource_id                   VARCHAR(128) NOT NULL,
  diff                          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_resource ON audit_logs (resource_type, resource_id, created_at DESC);
```

---

## 二、OpenAPI 3.1 / REST 接口详细设计

### 2.1 通用约定
- **Base URL**：`/api/v1`
- **鉴权方式**：
  - 数据面发布接口：`Authorization: Bearer <source_api_key>`
  - 管理台控制面接口：企业 SSO / JWT Bearer Token
- **统一错误体**：
```json
{
  "error": {
    "code": "SCHEMA_VALIDATION_FAILED",
    "message": "Field 'data.employees' must be a non-empty array",
    "details": [{ "path": "/employees", "keyword": "minItems" }],
    "requestId": "req_01JFQ9..."
  }
}
```

#### 事件命名规范（方案 A · 领域驱动）

事件定义的 `eventType` 对应 CloudEvents 的 `type`。从业务事实出发，按下表确定名称。

| 适用场景 | 结构 | 示例 |
| --- | --- | --- |
| 实体直接归属业务域 | `<domain>.<entity>.<action>` | `hr.employee.created` |
| 需要子域区分业务上下文 | `<domain>.<subdomain>.<entity>.<action>` | `hr.onboarding.milestone.reached` |

首段表示业务域，HR 业务使用 `hr`，外部隔离演练使用 `demo`。生产者身份由 CloudEvents `source` 承载。例如，`ec-core` 发布 `hr.onboarding.milestone.reached`，表示员工已到达入职里程碑。

末段使用英文过去分词，描述发布时已经发生的事实。里程碑用 `reached`，记录创建或变更用 `created`、`changed`，流程开始或完成用 `started`、`completed`，检测到风险用 `detected`。

新建时按 `@hrmc/shared` 导出的规则校验。总长度最多 128 个字符，段数为 3 或 4，每段以 ASCII 小写字母开头，后续可使用小写字母、数字和下划线。对应的词法正则为：

```regex
^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){2,3}$
```

事件类型在注册后保持稳定。同一业务事实的载荷演进通过 `schemaVersion`（如 `v1`、`v2`）区分，版本号独立于事件名。业务含义改变时注册新类型，迁移生产者与订阅后，可将旧定义标记为 `DEPRECATED`。历史定义仍可更新说明和状态。

---

### 2.2 数据面 API（事件发布与外部 Webhook 接入）

#### 1) 发布单个事件：`POST /api/v1/events/publish`
- **适用方**：EC 员工中心、其他内部业务系统、上游 Agent（HTTP 模式）。
- **请求头**：
  - `Authorization: Bearer hrmc_src_xxx`
  - `Idempotency-Key: hr:onboarding:milestone:2026-12-05:DAY_90`（推荐，防重复发布）
  - `X-Trace-Id: trace_xxx`（可选，Agent 派生事件时传递）
  - `X-Parent-Id: evt_xxx`（可选，记录父事件 ID，中心自动校验防死循环）
- **请求体**：
```json
{
  "eventType": "hr.onboarding.milestone.reached",
  "schemaVersion": "v1",
  "subject": "onboarding-180d-20261205",
  "occurredAt": "2026-12-05T09:00:00+08:00",
  "data": {
    "milestone": "DAY_90",
    "triggerDate": "2026-12-05",
    "employees": [
      {
        "empId": "E100234",
        "name": "张三",
        "departmentName": "基础架构部",
        "hireDate": "2026-09-06",
        "hrbpId": "E000102"
      }
    ]
  }
}
```
- **成功响应（`202 Accepted`）**：
```json
{
  "eventId": "evt_01JFQ8X9K2M3N4P5Q6R7S8T9",
  "traceId": "trace_01JFQ8X9K2M3N4P5Q6R7S8T9",
  "hopCount": 0,
  "deduplicated": false,
  "validationStatus": "VALID",
  "matchedSubscriptions": 2
}
```
- **关键错误码**：
  - `400 SCHEMA_VALIDATION_FAILED`（严格模式下参数不符合 JSON Schema）
  - `409 LOOP_DETECTED`（超过 `max_hops` 或检测到多 Agent 循环触发）
  - `200`（若命中幂等键，返回原 `eventId` 且 `deduplicated: true`）

#### 2) 批量发布事件：`POST /api/v1/events/publish:batch`
- 单次最多 100 条，请求体 `{ "events": [ ... ] }`，支持部分成功返回逐条结果数组。

#### 3) 外部 Webhook 事件源统一入口：`POST /api/v1/ingest/webhooks/{sourceCode}`
- 供非长连接模式的外部 SaaS（如飞书 Webhook 模式、Jira、GitHub）回调，交由对应 `EventSourcePlugin` 完成验签、解密与归一化。

---

### 2.3 出站 Webhook / Agent 投递协议规范

事件中心通过 `HTTP POST` 向订阅者（Aira / 业务系统）推送事件。

#### 标准出站请求头
| Header | 说明 | 示例 |
| :--- | :--- | :--- |
| `Content-Type` | 统一 JSON 编码 | `application/cloudevents+json` |
| `X-HRMC-Delivery-Id` | 本次投递单 ID（下游幂等推荐） | `dlv_01JFQ8Y1...` |
| `X-HRMC-Event-Id` | 事件唯一 ID | `evt_01JFQ8X9...` |
| `X-HRMC-Event-Type` | 事件类型 | `hr.onboarding.milestone.reached` |
| `X-HRMC-Timestamp` | Unix 秒级时间戳（防重放，建议校验 5 分钟内） | `1796432400` |
| `X-HRMC-Signature` | 签名：`v1=<hex(HMAC-SHA256(secret, timestamp + "." + rawBody))>` | `v1=9f8e7d...` |
| `X-HRMC-Attempt` | 当前第几次尝试 | `1` |

#### 单事件投递报文体
即标准 CloudEvents 1.0 JSON（见架构文档 3.2 节），直接透传经 Schema 校验后的完整事件 `data`。

#### 下游响应约定
- `200` / `201` / `202` / `204`：视为投递成功（`DELIVERED`，事件中心不托管下游任务执行状态，推荐 Agent 接收入队后立即返回 `202 Accepted`）；
- `408` / `429` / `5xx` / 网络超时：触发指数退避重试，超过 `maxAttempts` 进入 `DLQ`；
- `400` / `401` / `403` / `404`：默认判定为配置或契约错误，不重试直接入 `DLQ` 并告警。

---

### 2.4 控制面 API（可视化管理后台）

| 模块 | Method & Path | 核心功能 |
| :--- | :--- | :--- |
| **插件发现** | `GET /api/v1/plugins/sources` | 返回所有已注册事件源插件及其 `configSchema`（驱动前端动态表单） |
| | `GET /api/v1/plugins/sinks` | 返回所有已注册投递端插件及其 `configSchema` |
| **事件源管理** | `GET / POST /api/v1/sources` | 查询列表 / 创建事件源（自动签发 `apiKey`，仅创建时明文展示一次） |
| | `PATCH / DELETE /api/v1/sources/{id}` | 更新配置 / 删除 |
| | `POST /api/v1/sources/{id}/toggle` | 热启用 / 热停用事件源实例（动态启停飞书 WS 长连接） |
| **事件与 Schema** | `GET / POST /api/v1/events` | 查询事件目录 / 新建事件定义（同时创建 `v1` Schema） |
| | `GET / PATCH /api/v1/events/{id}` | 查看详情（含历史 Schema 版本）/ 更新校验策略、语义说明 |
| | `POST /api/v1/events/{id}/schemas` | 发布新版本 JSON Schema（如 `v2`）并切换生效版本 |
| | `POST /api/v1/events/{id}/playground` | **在线调试**：校验报文、预览命中的订阅列表，可选真实发送 |
| **消费者管理** | `GET / POST / PATCH /api/v1/consumers` | 注册/管理 Agent 与服务（`SERVICE`）；`mcpScopes` 与 MCP Key 仅对 `AGENT` 生效 |
| | `POST /api/v1/consumers/{id}/rotate-secret` | 轮换 Webhook 签名密钥或 MCP API Key |
| **订阅管理** | `GET / POST / PATCH /api/v1/subscriptions` | 配置订阅（HTTP Webhook 接收端、CEL 过滤与重试策略） |
| | `POST /api/v1/subscriptions/preview-filter` | 在线输入 CEL 表达式 + 示例 Payload，即时返回过滤布尔结果 |
| | `POST /api/v1/subscriptions/{id}/approve` | 待审批订阅通过 / 拒绝 |
| | `POST /api/v1/subscriptions/{id}/pause` / `resume` | 暂停 / 恢复投递 |
| **追踪与重放** | `GET /api/v1/instances` | 按 `eventType`、`sourceCode`、`subject`、`traceId`、时间范围分页检索 |
| | `GET /api/v1/instances/{eventId}/trace` | 返回基于 `traceId` 的**跨系统/跨多 Agent 传播链路树**与投递明细 |
| | `GET /api/v1/deliveries` | 按状态（如 `DLQ`、`FAILED`）或订阅筛选投递列表及尝试明细 |
| | `POST /api/v1/deliveries/{deliveryId}/retry` | 单条失败/DLQ 投递立即重试 |
| | `POST /api/v1/events/replay` | 按事件 ID 列表或时间范围 + 指定订阅批量重放 |

---

## 三、内置 MCP Server 接口详细设计

### 3.1 接入与安全规范
- **传输协议**：MCP over **Streamable HTTP**，挂载于同一后端服务的 `POST /mcp`（与 Fastify 同进程运行，零额外部署）。
- **身份与权限**：
  - Agent 通过 `Authorization: Bearer <consumer_mcp_api_key>` 接入；
  - 严格校验 `event_consumers.mcp_scopes`（仅 `catalog:read`、`event:publish` 两项，且仅对 `AGENT` 类型生效）；
  - 所有 MCP 调用均记录审计日志。

### 3.2 MCP Resources（只读事件目录上下文）

| Resource URI | MIME Type | 用途 |
| :--- | :--- | :--- |
| `hrmc://catalog/events` | `application/json` | 返回所有 `ACTIVE` 事件的摘要目录（`eventType`、`name`、`description`、`category`） |
| `hrmc://catalog/events/{eventType}` | `application/json` | 返回指定事件的完整 `jsonSchema` 与 `samplePayload` |

### 3.3 MCP Tools（3 个核心工具）

#### Tool 1: `list_event_catalog`
- **所需权限**：`catalog:read`
- **用途**：Agent 或开发者按分类/关键词搜索事件中心已开放的事件。
- **输入 Schema**：
```json
{
  "type": "object",
  "properties": {
    "category": { "type": "string", "description": "业务域标签（支持中文），如 入职管理 / 审批流程 / 组织人事" },
    "keyword": { "type": "string", "description": "按名称或语义描述模糊搜索" }
  }
}
```
- **返回**：匹配的事件列表（含 `eventType`, `name`, `description`, `activeSchemaVersion`）。

#### Tool 2: `get_event_schema`
- **所需权限**：`catalog:read`
- **用途**：获取事件精确的参数 JSON Schema 与示例 Payload，便于 Agent 构造合法发布参数或理解消费结构。
- **输入 Schema**：
```json
{
  "type": "object",
  "required": ["eventType"],
  "properties": {
    "eventType": { "type": "string" },
    "version": { "type": "string", "description": "可选，默认返回当前生效版本" }
  }
}
```

#### Tool 3: `publish_event`
- **所需权限**：`event:publish`
- **用途**：允许 Agent 直接发布事件给下游其他 Agent 或业务系统（可选传入 `parentId` 关联上游因果链路）。
- **输入 Schema**：
```json
{
  "type": "object",
  "required": ["eventType", "data"],
  "properties": {
    "eventType": { "type": "string", "description": "已注册的事件类型，如 hr.probation.followup.created" },
    "subject": { "type": "string", "description": "业务主体标识，如 emp:E100234" },
    "data": { "type": "object", "description": "必须符合该事件的 JSON Schema" },
    "idempotencyKey": { "type": "string", "description": "幂等键，防止 Agent 重试导致重复发事件" },
    "parentId": { "type": "string", "description": "触发本次发布的父事件 ID（用于链路追踪与防死循环）" }
  }
}
```
- **内置保护**：中心根据 `parentId` 自动继承 `traceId` 并将 `hopCount + 1`；若触发防循环阈值或 Schema 校验失败，返回清晰错误提示供 Agent 自我修正。

---

## 四、推荐工程目录结构（pnpm Monorepo）

```text
hr-message-center/
├── docs/
│   ├── spec.md
│   ├── architecture.md
│   └── detailed-design.md
├── packages/
│   └── shared/                 # 共享 TypeScript 类型、CloudEvents 定义、插件接口、内置事件模板
├── apps/
│   ├── server/                 # Fastify + Drizzle + pg-boss + MCP Server + Plugins
│   │   ├── src/
│   │   │   ├── db/             # Drizzle schema & migrations
│   │   │   ├── core/           # 事件校验、防死循环、CEL 过滤、重试引擎
│   │   │   ├── plugins/
│   │   │   │   ├── sources/    # http_push / feishu_ws / mcp（接口保留扩展）
│   │   │   │   └── sinks/      # webhook（当前唯一内置，接口保留扩展）
│   │   │   ├── routes/         # 数据面 API & 控制面 API
│   │   │   └── mcp/            # 内置 MCP Server (Resources + 3 Tools)
│   └── web/                    # React 18 + Vite + Ant Design 5 + @rjsf/antd
│       └── src/pages/          # 事件源 / 事件目录与Schema / 消费者与订阅 / 链路追踪与重放
├── docker-compose.yml          # 一键启动 PostgreSQL + hr-event-center
└── pnpm-workspace.yaml
```
