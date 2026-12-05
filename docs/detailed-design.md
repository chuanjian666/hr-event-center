# HR 消息/事件中心详细设计文档（DDL · OpenAPI · MCP）

> 配套架构文档：[architecture.md](./architecture.md)  
> 适用技术栈：TypeScript (Fastify) + PostgreSQL 16 + `pg-boss` + React 18 (AntD) + `@modelcontextprotocol/sdk`

---

## 一、PostgreSQL 16 数据库 DDL 设计

### 1.1 设计说明
- **单库承载**：业务元数据、事件实体（`JSONB`）、投递与回调轨迹、聚合批次均存于 `public` schema；轻量异步队列由 `pg-boss` 自动管理于独立的 `pgboss` schema，零外部队列依赖。
- **敏感配置隔离**：所有连接密钥/Token 均分为 `*_public`（明文 `JSONB`，供列表展示和检索）与 `*_encrypted`（应用层 AES-256-GCM 加密密文），避免凭证泄露。
- **ID 规范**：核心配置表使用 `UUID`；高频追踪对象（事件实例、投递单、批次）使用带业务前缀的 **ULID**（如 `evt_01J...`、`dlv_01J...`、`bat_01J...`），兼具全局唯一、时间有序与排障可读性。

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
-- 涵盖业务系统(EC)、外部协同(飞书)、上游Agent(Aira)、可选MQ(Kafka)
-- ============================================================================
CREATE TABLE event_sources (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code                          VARCHAR(64) NOT NULL UNIQUE,          -- 如 ec-core / feishu-hr / agent-aira
  name                          VARCHAR(128) NOT NULL,
  description                   TEXT NOT NULL DEFAULT '',
  source_kind                   VARCHAR(24) NOT NULL
                                CHECK (source_kind IN ('SYSTEM', 'SAAS', 'AGENT', 'MQ')),
  plugin_type                   VARCHAR(64) NOT NULL,                 -- http_push / mcp / feishu_ws / kafka_consumer
  config_public                 JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 非敏感配置（如 topic、订阅事件列表）
  config_encrypted              TEXT,                                 -- AES-256-GCM 加密后的敏感配置（appSecret/SASL等）
  api_key_hash                  VARCHAR(128),                         -- SHA-256 哈希，用于 http_push / mcp 鉴权
  api_key_prefix                VARCHAR(16),                          -- 脱敏展示前缀，如 hrmc_src_a1b2
  inbound_signing_secret_enc    TEXT,                                 -- 可选：入站 Webhook 验签密钥（加密）
  status                        VARCHAR(24) NOT NULL DEFAULT 'ENABLED'
                                CHECK (status IN ('ENABLED', 'DISABLED', 'ERROR')),
  last_health_check_at          TIMESTAMPTZ,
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
  event_type                    VARCHAR(128) NOT NULL UNIQUE,         -- 规范：<域>.<模块>.<动作>，如 ec.onboarding.milestone.reminder
  name                          VARCHAR(128) NOT NULL,                -- 中文名：员工入职周期提醒
  description                   TEXT NOT NULL DEFAULT '',             -- 详细业务语义（供管理台与 LLM/Agent 理解）
  category                      VARCHAR(64) NOT NULL DEFAULT 'general', -- onboarding / approval / org / agent_derived
  source_id                     UUID REFERENCES event_sources(id) ON DELETE RESTRICT, -- 主归属事件源（可空表示允许跨源发布）
  active_schema_version         VARCHAR(32) NOT NULL DEFAULT 'v1',
  validation_mode               VARCHAR(16) NOT NULL DEFAULT 'STRICT'
                                CHECK (validation_mode IN ('STRICT', 'WARN', 'NONE')),
  dedup_window_seconds          INT NOT NULL DEFAULT 86400 CHECK (dedup_window_seconds >= 0),
  max_hops                      INT NOT NULL DEFAULT 5 CHECK (max_hops BETWEEN 1 AND 20),
  sensitivity_level             VARCHAR(24) NOT NULL DEFAULT 'INTERNAL'
                                CHECK (sensitivity_level IN ('PUBLIC', 'INTERNAL', 'CONFIDENTIAL')),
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
  field_semantics               JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 字段级敏感度/业务注解，如 {"employees[].phone": {"pii": true}}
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
                                CHECK (consumer_type IN ('AGENT', 'SYSTEM', 'BOT')),
  owner_name                    VARCHAR(64) NOT NULL DEFAULT '',
  owner_contact                 VARCHAR(128) NOT NULL DEFAULT '',     -- 飞书邮箱或 open_id
  signing_secret_encrypted      TEXT NOT NULL,                        -- 出站 Webhook HMAC-SHA256 签名密钥
  mcp_api_key_hash              VARCHAR(128),                         -- 该 Agent 调用内置 MCP Server 的凭证哈希
  mcp_api_key_prefix            VARCHAR(16),
  mcp_scopes                    TEXT[] NOT NULL DEFAULT ARRAY['catalog:read'], -- catalog:read / event:publish / history:read / delivery:callback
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
  sink_type                     VARCHAR(64) NOT NULL,                 -- webhook / a2a / feishu_bot / kafka_producer
  sink_config_public            JSONB NOT NULL DEFAULT '{}'::jsonb,   -- 如 {"url": "https://aira.internal/events", "method": "POST"}
  sink_config_encrypted         TEXT,                                 -- 如自定义 Authorization Header / Token
  filter_expr                   TEXT,                                 -- CEL 过滤表达式，如 data.milestone == 'DAY_1'
  transform_rule                JSONB NOT NULL DEFAULT '{"mode":"NONE"}'::jsonb,
                                -- {"mode":"ALLOWLIST"|"REDACT"|"NONE", "includeFields":[], "redactFields":[]}
  delivery_mode                 VARCHAR(16) NOT NULL DEFAULT 'REALTIME'
                                CHECK (delivery_mode IN ('REALTIME', 'DIGEST')),
  digest_config                 JSONB,
                                -- {"windowType":"INTERVAL"|"CRON", "intervalSeconds":600, "cron":"0 9 * * *", "groupBy":"data.milestone", "maxBatchSize":100}
  retry_policy                  JSONB NOT NULL DEFAULT '{"maxAttempts":5,"initialDelaySec":10,"backoffMultiplier":3,"timeoutMs":8000}'::jsonb,
  shadow_mode                   BOOLEAN NOT NULL DEFAULT FALSE,       -- 影子订阅：用于新 Agent 灰度调试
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
  correlation_id                VARCHAR(64) NOT NULL,                 -- 全链路追踪 ID
  causation_id                  VARCHAR(64) REFERENCES event_instances(id), -- 父事件 ID（根事件为 NULL）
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
CREATE INDEX idx_event_instances_correlation ON event_instances (correlation_id, received_at ASC);
CREATE INDEX idx_event_instances_subject ON event_instances (subject, received_at DESC) WHERE subject IS NOT NULL;
CREATE INDEX idx_event_instances_payload_gin ON event_instances USING GIN (payload jsonb_path_ops);

-- ============================================================================
-- 7. Digest 聚合批次表 (digest_batches) & 批次事件关联表 (digest_batch_events)
-- ============================================================================
CREATE TABLE digest_batches (
  id                            VARCHAR(64) PRIMARY KEY,              -- bat_<ULID>
  subscription_id               UUID NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  group_key                     VARCHAR(255) NOT NULL DEFAULT 'default',
  window_start                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  window_end                    TIMESTAMPTZ NOT NULL,                 -- 计划刷出投递时间
  event_count                   INT NOT NULL DEFAULT 0,
  status                        VARCHAR(24) NOT NULL DEFAULT 'OPEN'
                                CHECK (status IN ('OPEN', 'FLUSHING', 'DELIVERED', 'FAILED')),
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 同一订阅 + 分组键同一时刻最多存在一个 OPEN 窗口，保证并发原子写入
CREATE UNIQUE INDEX uq_digest_batches_open
  ON digest_batches (subscription_id, group_key)
  WHERE status = 'OPEN';

CREATE INDEX idx_digest_batches_due ON digest_batches (window_end) WHERE status = 'OPEN';
CREATE TRIGGER trg_digest_batches_updated_at BEFORE UPDATE ON digest_batches
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE digest_batch_events (
  batch_id                      VARCHAR(64) NOT NULL REFERENCES digest_batches(id) ON DELETE CASCADE,
  event_instance_id             VARCHAR(64) NOT NULL REFERENCES event_instances(id) ON DELETE CASCADE,
  added_at                      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (batch_id, event_instance_id)
);

CREATE INDEX idx_digest_batch_events_event ON digest_batch_events (event_instance_id);

-- ============================================================================
-- 8. 订阅投递单表 (event_deliveries) & 单次尝试明细表 (event_delivery_attempts)
-- ============================================================================
CREATE TABLE event_deliveries (
  id                            VARCHAR(64) PRIMARY KEY,              -- dlv_<ULID>
  subscription_id               UUID NOT NULL REFERENCES event_subscriptions(id) ON DELETE CASCADE,
  event_instance_id             VARCHAR(64) REFERENCES event_instances(id) ON DELETE CASCADE, -- REALTIME 时必填
  digest_batch_id               VARCHAR(64) REFERENCES digest_batches(id) ON DELETE CASCADE,  -- DIGEST 时必填
  delivery_mode                 VARCHAR(16) NOT NULL CHECK (delivery_mode IN ('REALTIME', 'DIGEST')),
  is_shadow                     BOOLEAN NOT NULL DEFAULT FALSE,
  delivery_status               VARCHAR(24) NOT NULL DEFAULT 'PENDING'
                                CHECK (delivery_status IN ('PENDING', 'FILTERED_OUT', 'DELIVERED', 'RETRYING', 'FAILED', 'DLQ')),
  callback_status               VARCHAR(24) NOT NULL DEFAULT 'NONE'
                                CHECK (callback_status IN ('NONE', 'ACCEPTED', 'PROCESSING', 'SUCCEEDED', 'FAILED')),
  callback_token_hash           VARCHAR(128),                         -- 下游 Agent 异步回写令牌哈希
  callback_expires_at           TIMESTAMPTZ,
  callback_summary              JSONB,                                -- Agent 回写的结构化处理摘要
  callback_received_at          TIMESTAMPTZ,
  delivered_payload_snapshot    JSONB,                                -- 裁剪/脱敏后的实际出站报文快照（用于排障审计）
  attempt_count                 INT NOT NULL DEFAULT 0,
  max_attempts                  INT NOT NULL DEFAULT 5,
  next_retry_at                 TIMESTAMPTZ,
  last_http_status              INT,
  last_error                    TEXT,
  last_latency_ms               INT,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (
    (delivery_mode = 'REALTIME' AND event_instance_id IS NOT NULL AND digest_batch_id IS NULL) OR
    (delivery_mode = 'DIGEST'   AND digest_batch_id IS NOT NULL)
  )
);

CREATE INDEX idx_deliveries_event ON event_deliveries (event_instance_id) WHERE event_instance_id IS NOT NULL;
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
-- 9. 管理后台审计日志表 (audit_logs)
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
  - Agent 异步回写接口：`Authorization: Bearer <callback_token>`（单次投递签发，默认有效期 24h）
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

---

### 2.2 数据面 API（事件发布、外部 Webhook 接入与 Agent 回调）

#### 1) 发布单个事件：`POST /api/v1/events/publish`
- **适用方**：EC 员工中心、其他内部业务系统、上游 Agent（HTTP 模式）。
- **请求头**：
  - `Authorization: Bearer hrmc_src_xxx`
  - `Idempotency-Key: ec:onboarding:reminder:2026-12-05:DAY_90`（推荐，防重复发布）
  - `X-Correlation-Id: corr_xxx`（可选，Agent 派生事件时传递）
  - `X-Causation-Id: evt_xxx`（可选，记录父事件 ID，中心自动校验防死循环）
- **请求体**：
```json
{
  "eventType": "ec.onboarding.milestone.reminder",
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
  "correlationId": "corr_01JFQ8X9K2M3N4P5Q6R7S8T9",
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

#### 3) Agent 异步处理结果回写：`POST /api/v1/deliveries/{deliveryId}/callback`
- **适用方**：Aira 等下游 AI Agent 在完成异步聚合/推理后回写状态。
- **请求头**：`Authorization: Bearer <X-HRMC-Callback-Token>`
- **请求体**：
```json
{
  "status": "SUCCEEDED",
  "summary": {
    "message": "已按 HRBP 聚合 12 名 90 天转正提醒，成功推送 3 位 HRBP",
    "notifiedHrbpCount": 3,
    "derivedEventIds": ["evt_01JFQ9ABC..."]
  }
}
```
- **响应（`200 OK`）**：`{ "deliveryId": "dlv_...", "callbackStatus": "SUCCEEDED" }`

#### 4) 外部 Webhook 事件源统一入口：`POST /api/v1/ingest/webhooks/{sourceCode}`
- 供非长连接模式的外部 SaaS（如飞书 Webhook 模式、Jira、GitHub）回调，交由对应 `EventSourcePlugin` 完成验签、解密与归一化。

---

### 2.3 出站 Webhook / Agent 投递协议规范

事件中心通过 `HTTP POST` 向订阅者（Aira / 业务系统）推送事件。

#### 标准出站请求头
| Header | 说明 | 示例 |
| :--- | :--- | :--- |
| `Content-Type` | 统一 JSON 编码 | `application/cloudevents+json`（实时）/ `application/json`（聚合） |
| `X-HRMC-Delivery-Id` | 本次投递单 ID（下游幂等推荐） | `dlv_01JFQ8Y1...` |
| `X-HRMC-Event-Id` | 事件唯一 ID（实时模式） | `evt_01JFQ8X9...` |
| `X-HRMC-Event-Type` | 事件类型 | `ec.onboarding.milestone.reminder` |
| `X-HRMC-Timestamp` | Unix 秒级时间戳（防重放，建议校验 5 分钟内） | `1796432400` |
| `X-HRMC-Signature` | 签名：`v1=<hex(HMAC-SHA256(secret, timestamp + "." + rawBody))>` | `v1=9f8e7d...` |
| `X-HRMC-Attempt` | 当前第几次尝试 | `1` |
| `X-HRMC-Callback-Url` | Agent 异步结果回写地址 | `https://events.hr.internal/api/v1/deliveries/dlv_.../callback` |
| `X-HRMC-Callback-Token` | 单次投递回写短期 Token | `cbk_...` |
| `X-HRMC-Shadow` | 是否为影子调试流量 | `false` |

#### 实时投递报文体（`REALTIME`）
即标准 CloudEvents 1.0 JSON（见架构文档 3.2 节），其中 `data` 已按订阅规则完成字段裁剪/脱敏。

#### 聚合批次报文体（`DIGEST`）
```json
{
  "specversion": "1.0",
  "mode": "DIGEST",
  "batchId": "bat_01JFQ900...",
  "eventType": "feishu.hr.employee.changed",
  "groupKey": "DEPT_TECH_01",
  "windowStart": "2026-12-05T09:00:00+08:00",
  "windowEnd": "2026-12-05T18:00:00+08:00",
  "count": 2,
  "events": [
    { "id": "evt_1...", "time": "...", "data": { "...": "..." } },
    { "id": "evt_2...", "time": "...", "data": { "...": "..." } }
  ]
}
```

#### 下游响应约定
- `200` / `201` / `202` / `204`：视为投递成功（推荐 Agent 接收入队后立即返回 `202 Accepted`）；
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
| | `POST /api/v1/sources/{id}/test` | 调用插件 `testConnection()` 校验飞书凭证/Kafka 连通性 |
| | `POST /api/v1/sources/{id}/toggle` | 热启用 / 热停用事件源实例（动态启停飞书 WS 或 Kafka 消费组） |
| **事件与 Schema** | `GET / POST /api/v1/events` | 查询事件目录 / 新建事件定义（同时创建 `v1` Schema） |
| | `GET / PATCH /api/v1/events/{id}` | 查看详情（含历史 Schema 版本）/ 更新校验策略、敏感度、语义说明 |
| | `POST /api/v1/events/{id}/schemas` | 发布新版本 JSON Schema（如 `v2`）并切换生效版本 |
| | `POST /api/v1/events/{id}/playground` | **在线调试**：校验报文、预览命中哪些订阅及脱敏结果，可选真实发送 |
| **消费者管理** | `GET / POST / PATCH /api/v1/consumers` | 注册/管理 Agent 与业务系统，配置 `mcpScopes` 与限流 |
| | `POST /api/v1/consumers/{id}/rotate-secret` | 轮换 Webhook 签名密钥或 MCP API Key |
| **订阅管理** | `GET / POST / PATCH /api/v1/subscriptions` | 配置订阅（CEL 过滤、字段裁剪/脱敏、实时/Digest 聚合、影子模式） |
| | `POST /api/v1/subscriptions/preview-filter` | 在线输入 CEL 表达式 + 示例 Payload，即时返回过滤布尔结果与脱敏后 JSON |
| | `POST /api/v1/subscriptions/{id}/approve` | 敏感事件订阅审批通过 / 拒绝 |
| | `POST /api/v1/subscriptions/{id}/pause` / `resume` | 暂停 / 恢复投递 |
| **追踪与重放** | `GET /api/v1/instances` | 按 `eventType`、`sourceCode`、`subject`、`correlationId`、时间范围分页检索 |
| | `GET /api/v1/instances/{eventId}/trace` | 返回基于 `correlationId` 的**跨系统/跨多 Agent 传播链路树**与投递/回调明细 |
| | `GET /api/v1/deliveries` | 按状态（如 `DLQ`、`FAILED`）或订阅筛选投递列表及尝试明细 |
| | `POST /api/v1/deliveries/{deliveryId}/retry` | 单条失败/DLQ 投递立即重试 |
| | `POST /api/v1/events/replay` | 按事件 ID 列表或时间范围 + 指定订阅批量重放（可选强制 `shadowMode: true`） |

---

## 三、内置 MCP Server 接口详细设计

### 3.1 接入与安全规范
- **传输协议**：MCP over **Streamable HTTP**，挂载于同一后端服务的 `POST /mcp`（与 Fastify 同进程运行，零额外部署）。
- **身份与权限**：
  - Agent 通过 `Authorization: Bearer <consumer_mcp_api_key>` 接入；
  - 严格校验 `event_consumers.mcp_scopes`（`catalog:read`、`event:publish`、`history:read`、`delivery:callback`）；
  - 所有 MCP 调用均记录审计日志，且 `query_event_history` **仅返回该 Agent 有权限订阅的事件**，并自动套用对应订阅的字段脱敏规则，防止越权访问 HR 敏感数据。

### 3.2 MCP Resources（只读事件目录上下文）

| Resource URI | MIME Type | 用途 |
| :--- | :--- | :--- |
| `hrmc://catalog/events` | `application/json` | 返回所有 `ACTIVE` 事件的摘要目录（`eventType`、`name`、`description`、`category`、`sensitivityLevel`） |
| `hrmc://catalog/events/{eventType}` | `application/json` | 返回指定事件的完整 `jsonSchema`、`fieldSemantics` 与 `samplePayload` |

### 3.3 MCP Tools（5 个核心工具）

#### Tool 1: `list_event_catalog`
- **所需权限**：`catalog:read`
- **用途**：Agent 或开发者按分类/关键词搜索事件中心已开放的事件。
- **输入 Schema**：
```json
{
  "type": "object",
  "properties": {
    "category": { "type": "string", "description": "事件分类，如 onboarding / approval / org" },
    "keyword": { "type": "string", "description": "按名称或语义描述模糊搜索" }
  }
}
```
- **返回**：匹配的事件列表（含 `eventType`, `name`, `description`, `activeSchemaVersion`, `sensitivityLevel`）。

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
- **用途**：允许上游 Agent（如 Aira）在推理结束后直接发布派生事件给下游其他 Agent 或业务系统。
- **输入 Schema**：
```json
{
  "type": "object",
  "required": ["eventType", "data"],
  "properties": {
    "eventType": { "type": "string", "description": "已注册的事件类型，如 aira.onboarding.risk.detected" },
    "subject": { "type": "string", "description": "业务主体标识，如 emp:E100234" },
    "data": { "type": "object", "description": "必须符合该事件的 JSON Schema" },
    "idempotencyKey": { "type": "string", "description": "幂等键，防止 Agent 重试导致重复发事件" },
    "causationId": { "type": "string", "description": "触发本次发布的父事件 ID（用于链路追踪与防死循环）" }
  }
}
```
- **内置保护**：中心根据 `causationId` 自动继承 `correlationId` 并将 `hopCount + 1`；若触发防循环阈值或 Schema 校验失败，返回清晰错误提示供 Agent 自我修正。

#### Tool 4: `query_event_history`
- **所需权限**：`history:read`
- **用途**：下游 Agent 处理某项任务时（例如 Aira 收到入职 90 天提醒），主动查询该员工或相关上下文近期发生过的其他事件（如近期飞书请假/绩效反馈事件），增强决策上下文。
- **输入 Schema**：
```json
{
  "type": "object",
  "properties": {
    "eventType": { "type": "string" },
    "subject": { "type": "string", "description": "如 emp:E100234" },
    "correlationId": { "type": "string" },
    "sinceHours": { "type": "integer", "default": 168, "maximum": 720 },
    "limit": { "type": "integer", "default": 20, "maximum": 50 }
  }
}
```
- **安全约束**：结果自动按当前 Agent 的订阅权限过滤并执行字段脱敏，不允许跨权限读取未授权的 `CONFIDENTIAL` 事件。

#### Tool 5: `report_delivery_result`
- **所需权限**：`delivery:callback`
- **用途**：下游 Agent 处理完事件后，无需手写 HTTP Callback 客户端，可直接调用本 MCP Tool 回写任务结果，打通管理台可观测闭环。
- **输入 Schema**：
```json
{
  "type": "object",
  "required": ["deliveryId", "status"],
  "properties": {
    "deliveryId": { "type": "string", "description": "投递请求头中的 X-HRMC-Delivery-Id" },
    "status": { "type": "string", "enum": ["PROCESSING", "SUCCEEDED", "FAILED"] },
    "summary": { "type": "object", "description": "结构化处理结果摘要" }
  }
}
```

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
│   │   │   ├── core/           # 事件校验、防死循环、CEL 过滤、脱敏、Digest 聚合调度、重试引擎
│   │   │   ├── plugins/
│   │   │   │   ├── sources/    # http_push / feishu_ws / kafka_consumer
│   │   │   │   └── sinks/      # webhook / feishu_bot / kafka_producer
│   │   │   ├── routes/         # 数据面 API & 控制面 API
│   │   │   └── mcp/            # 内置 MCP Server (Resources + 5 Tools)
│   └── web/                    # React 18 + Vite + Ant Design 5 + @rjsf/antd
│       └── src/pages/          # 事件源 / 事件目录与Schema / 消费者与订阅 / 链路追踪与重放
├── docker-compose.yml          # 一键启动 PostgreSQL + hr-event-center
└── pnpm-workspace.yaml
```
