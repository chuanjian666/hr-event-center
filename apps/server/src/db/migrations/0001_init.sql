-- 启用常用扩展
CREATE EXTENSION IF NOT EXISTS pgcrypto WITH SCHEMA public;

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
CREATE TABLE IF NOT EXISTS event_sources (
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

CREATE INDEX IF NOT EXISTS idx_event_sources_plugin_status ON event_sources (plugin_type, status);
CREATE OR REPLACE TRIGGER trg_event_sources_updated_at BEFORE UPDATE ON event_sources
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 2. 事件目录/定义表 (event_definitions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS event_definitions (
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

CREATE INDEX IF NOT EXISTS idx_event_definitions_category_status ON event_definitions (category, status);
CREATE INDEX IF NOT EXISTS idx_event_definitions_source_id ON event_definitions (source_id);
CREATE OR REPLACE TRIGGER trg_event_definitions_updated_at BEFORE UPDATE ON event_definitions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 3. 事件参数 Schema 版本表 (event_schema_versions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS event_schema_versions (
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
CREATE TABLE IF NOT EXISTS event_consumers (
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

CREATE INDEX IF NOT EXISTS idx_event_consumers_type_status ON event_consumers (consumer_type, status);
CREATE OR REPLACE TRIGGER trg_event_consumers_updated_at BEFORE UPDATE ON event_consumers
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 5. 事件订阅与路由规则表 (event_subscriptions)
-- ============================================================================
CREATE TABLE IF NOT EXISTS event_subscriptions (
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

CREATE INDEX IF NOT EXISTS idx_subscriptions_event_active ON event_subscriptions (event_id) WHERE status = 'ACTIVE';
CREATE INDEX IF NOT EXISTS idx_subscriptions_consumer ON event_subscriptions (consumer_id, status);
CREATE OR REPLACE TRIGGER trg_event_subscriptions_updated_at BEFORE UPDATE ON event_subscriptions
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ============================================================================
-- 6. 事件实例表 (event_instances)
-- 存储归一化后的事件正文、多 Agent 传播链路与幂等键
-- ============================================================================
CREATE TABLE IF NOT EXISTS event_instances (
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
CREATE UNIQUE INDEX IF NOT EXISTS uq_event_instances_idempotency
  ON event_instances (source_code, event_type, idempotency_key)
  WHERE idempotency_key IS NOT NULL AND is_replay = FALSE;

CREATE INDEX IF NOT EXISTS idx_event_instances_type_received ON event_instances (event_type, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_instances_trace ON event_instances (trace_id, received_at ASC);
CREATE INDEX IF NOT EXISTS idx_event_instances_subject ON event_instances (subject, received_at DESC) WHERE subject IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_event_instances_payload_gin ON event_instances USING GIN (payload jsonb_path_ops);

-- ============================================================================
-- 7. 订阅投递单表 (event_deliveries) & 单次尝试明细表 (event_delivery_attempts)
-- ============================================================================
CREATE TABLE IF NOT EXISTS event_deliveries (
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

CREATE INDEX IF NOT EXISTS idx_deliveries_event ON event_deliveries (event_instance_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_sub_status ON event_deliveries (subscription_id, delivery_status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_deliveries_dlq ON event_deliveries (created_at DESC) WHERE delivery_status = 'DLQ';
CREATE OR REPLACE TRIGGER trg_event_deliveries_updated_at BEFORE UPDATE ON event_deliveries
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE IF NOT EXISTS event_delivery_attempts (
  id                            BIGSERIAL PRIMARY KEY,
  delivery_id                   VARCHAR(64) NOT NULL REFERENCES event_deliveries(id) ON DELETE CASCADE,
  attempt_no                    INT NOT NULL,
  http_status                   INT,
  response_body                 TEXT,                                 -- 截断保留前 4KB
  error_message                 TEXT,
  latency_ms                    INT NOT NULL DEFAULT 0,
  attempted_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_delivery_attempts_delivery ON event_delivery_attempts (delivery_id, attempt_no);

-- ============================================================================
-- 8. 管理后台审计日志表 (audit_logs)
-- ============================================================================
CREATE TABLE IF NOT EXISTS audit_logs (
  id                            BIGSERIAL PRIMARY KEY,
  actor                         VARCHAR(128) NOT NULL,
  action                        VARCHAR(64) NOT NULL,                 -- CREATE_EVENT / APPROVE_SUBSCRIPTION / REPLAY_EVENTS ...
  resource_type                 VARCHAR(64) NOT NULL,
  resource_id                   VARCHAR(128) NOT NULL,
  diff                          JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at                    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_resource ON audit_logs (resource_type, resource_id, created_at DESC);
