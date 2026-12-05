# Phase 2 后端服务、真实数据库联调与内置 MCP Server 实现规范

> 角色分工：Antigravity (Architect & Reviewer) 负责规范定义与代码评审；Codex 负责工程实现与自测验证。  
> 关联设计文档：[architecture.md](./architecture.md) · [detailed-design.md](./detailed-design.md) · [phase1-prototype-spec.md](./phase1-prototype-spec.md)

---

## 1. 目标与范围

在现有 `hr-message-center` Monorepo（`packages/shared` + `apps/web`）基础上，新增真实后端服务 `apps/server`（`@hrmc/server`），打通 **PostgreSQL 持久化 + `pg-boss` 异步可靠投递 + HTTP Push / Webhook 主链路 + 内置 MCP Server + 管理后台联调**。

### 1.1 本期包含（In Scope）
1. **后端工程 `apps/server`（TypeScript + Fastify + Drizzle ORM + PostgreSQL + `pg-boss`）**：
   - 严格按照 [detailed-design.md](./detailed-design.md) 落地全部 9 张表（`event_sources`、`event_definitions`、`event_schema_versions`、`event_consumers`、`event_subscriptions`、`event_instances`、`event_deliveries`、`event_delivery_attempts`、`audit_logs`）及幂等唯一索引。
   - 复用本机已运行的 `hr-metrics-postgres-1`（`127.0.0.1:55432`），使用独立数据库 `hr_event_center`（运行库）和 `hr_event_center_test`（自动化测试库），不触碰任何其他库。
   - 敏感配置与密钥安全：AES-256-GCM 加密存储（`config_encrypted`、`signing_secret_encrypted`、`sink_config_encrypted`），SHA-256 哈希 + 常量时间比对校验 API Key / MCP Key。
2. **数据面与异步可靠投递**：
   - `POST /api/v1/events/publish` 与 `POST /api/v1/events/publish:batch`（`http_push` 事件源 API Key 鉴权、JSON Schema 校验、幂等去重、Loop Guard 防死循环、CloudEvents 1.0 归一化落库）。
   - `pg-boss` 轻量异步任务队列 + **HTTP Webhook Sink**：标准 `X-HRMC-*` 请求头、`v1=<HMAC-SHA256>` 签名、`200/201/202/204` 确认 `DELIVERED`、`400/401/403/404` 直入 `DLQ`、`408/429/5xx`/超时按订阅 `retry_policy` 执行指数退避重试直至成功或进 `DLQ`。
   - 手动单条重试（`POST /api/v1/deliveries/:deliveryId/retry`）与历史事件重放（`POST /api/v1/events/replay`）。
3. **内置 MCP Server（Streamable HTTP `POST /mcp`）**：
   - 基于 `@modelcontextprotocol/sdk` 与 Fastify 同进程挂载，无状态请求模式（Stateless Streamable HTTP）。
   - 严格校验 `AGENT` 类型消费者的 `mcp_api_key_hash` 与 `mcp_scopes`（`catalog:read`、`event:publish`）。
   - 提供 2 类只读 Resources（`hrmc://catalog/events`、`hrmc://catalog/events/{eventType}`）与 3 个核心 Tools（`list_event_catalog`、`get_event_schema`、`publish_event`），每次调用写入 `audit_logs`。
4. **控制面 REST API + 可选简单管理员 Token**：
   - 实现 [detailed-design.md](./detailed-design.md) 2.4 节控制面接口及前端状态聚合接口 `GET /api/v1/bootstrap`。
   - 环境变量 `ADMIN_TOKEN`：未配置时免密直连（便于本地与内部快速联调）；配置后所有控制面 `/api/v1/*` 接口要求 `Authorization: Bearer <ADMIN_TOKEN>`（数据面 `/api/v1/events/publish*` 与 `/mcp` 始终独立走各自的 API Key 鉴权）。
   - 控制面 MCP 模拟调试接口（`POST /api/v1/mcp/simulate/tool`、`POST /api/v1/mcp/simulate/resource`），供管理台 `McpHubPage` 在不暴露明文 MCP Key 的前提下真实联调后端 MCP 逻辑。
5. **前端管理台 `apps/web` 接入真实后端**：
   - 新增 `HttpApiClient` 实现 `@hrmc/shared` 的 `ApiClient` 接口；通过环境变量 `VITE_API_MODE` 控制（默认 `http` 接真实后端，设为 `mock` 仍可回退纯本地原型模式，不破坏现有 56 个共享单测）。
   - Vite 开发代理 `/api`、`/mcp`、`/health` 到后端服务（默认 `http://127.0.0.1:3001`）；生产构建后 `apps/server` 支持通过 `@fastify/static` 直接托管 `apps/web/dist`。

### 1.2 本期明确不做（Out of Scope）
- **飞书长连接事件源（`feishu_ws`）**：本期**不引入** `@larksuiteoapi/node-sdk`，**不实现**飞书运行时连接；保留 `EventSourcePlugin` 插件注册表接口供后续扩展。真实后端仅注册 `http_push` 与 `mcp` 两个事件源插件（对不支持的 `pluginType` 返回 `400 PLUGIN_NOT_SUPPORTED`），种子数据中也不预置飞书事件源。
- **企业 SSO 登录**：本期仅支持可选 `ADMIN_TOKEN`，后续再对接公司 SSO。
- **v2.1 已裁剪功能**：Kafka 插件、Digest 聚合、敏感等级与字段脱敏、Shadow Mode、Agent 异步回调、消费者历史查询接口。

---

## 2. 工程目录结构与包配置

延续现有 **npm workspaces**（`Node.js v24` + `npm`），新增 `apps/server`：

```text
hr-message-center/
├── .env.example                        # 环境变量模板（DATABASE_URL / PORT / ENCRYPTION_KEY / ADMIN_TOKEN 等）
├── package.json                        # 新增 dev:server / db:migrate / db:seed，更新 test / build
├── packages/shared/                    # 复用现有类型、Schema 校验、CEL 过滤、Loop Guard（保持 56 个测试通过）
├── apps/
│   ├── server/                         # @hrmc/server
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── vitest.config.ts
│   │   └── src/
│   │       ├── index.ts                # 服务启动入口（迁移校验 + pg-boss 启动 + Fastify 监听 + 优雅停机）
│   │       ├── app.ts                  # buildApp() 工厂（便于集成测试复用）
│   │       ├── config.ts               # 强类型环境变量解析与校验
│   │       ├── db/
│   │       │   ├── client.ts           # pg Pool + Drizzle 实例
│   │       │   ├── schema.ts           # 9 张表 Drizzle ORM Schema 定义
│   │       │   ├── migrations/
│   │       │   │   └── 0001_init.sql   # 与 detailed-design.md 对齐的完整幂等 DDL
│   │       │   ├── migrate.ts          # 幂等迁移执行器（记录 _schema_migrations）
│   │       │   └── seed.ts             # 幂等初始化种子数据（仅含 ec-core / agent-aira 等非飞书真实场景）
│   │       ├── core/
│   │       │   ├── id.ts               # ULID 生成器（evt_ / dlv_ / trace_ / req_）
│   │       │   ├── crypto.ts           # AES-256-GCM 加密解密、SHA-256 哈希与常量时间比对、Webhook HMAC-SHA256 签名
│   │       │   ├── errors.ts           # DomainError -> HTTP Status & 统一 ApiFailure 映射
│   │       │   ├── auth.ts             # 可选 ADMIN_TOKEN、Source API Key、Consumer MCP Key 鉴权
│   │       │   ├── ingestService.ts    # 事件发布、幂等、Loop Guard、Schema 校验、CEL 路由、落库与入队、重放
│   │       │   ├── deliveryWorker.ts   # pg-boss worker：出站 Webhook 投递、记录尝试、退避重排、DLQ 与手动重试
│   │       │   └── stateMapper.ts      # 数据库记录 -> @hrmc/shared RuntimeState / DTO 映射
│   │       ├── plugins/
│   │       │   ├── registry.ts         # EventSourcePlugin & EventSinkPlugin 注册表（预留扩展接口）
│   │       │   ├── sources/            # httpPush.ts / mcp.ts（本期内置 2 个）
│   │       │   └── sinks/
│   │       │       └── webhook.ts      # HTTP Webhook 投递实现（HMAC 签名、超时控制、响应分类）
│   │       ├── routes/
│   │       │   ├── health.ts           # GET /health
│   │       │   ├── ingest.ts           # POST /api/v1/events/publish, :batch
│   │       │   ├── controlPlane.ts     # 插件/事件源/事件目录/Schema/Playground/消费者/订阅/追踪/重放/bootstrap
│   │       │   └── mcpSimulate.ts      # POST /api/v1/mcp/simulate/tool & /resource
│   │       ├── mcp/
│   │       │   ├── handlers.ts         # MCP 资源与 3 个工具核心业务逻辑（供 /mcp 与模拟器共用）
│   │       │   └── server.ts           # Streamable HTTP MCP Server 挂载到 POST /mcp
│   │       └── __tests__/
│   │           ├── crypto.test.ts      # 加密、哈希、HMAC 签名单元测试
│   │           └── integration.test.ts # 基于真实 PG (hr_event_center_test) + 本地 Webhook 测试桩的全链路集成测试
│   └── web/
│       ├── vite.config.ts              # 增加 /api, /mcp, /health -> http://127.0.0.1:3001 代理
│       └── src/
│           ├── api/
│           │   ├── client.ts           # 按 VITE_API_MODE（默认 http，可选 mock）导出 apiClient 与模式信息
│           │   └── httpClient.ts       # 真实后端 ApiClient 实现（含 Admin Token 头支持、状态缓存刷新、进行中投递轮询）
│           ├── App.tsx                 # 模式徽章切换、实时模式「刷新数据」与可选 Token 配置弹窗
│           ├── pages/SourcesPage.tsx   # 实时模式下仅展示服务端已注册的 sourcePlugins（隐藏未实现的 feishu_ws）
│           └── pages/McpHubPage.tsx    # 空事件列表防御保护 + 实时模式接入说明
```

---

## 3. 核心技术契约与行为规则

### 3.1 环境变量与数据库配置
在 `.env.example` 中提供清晰模板（绝不将真实生产密钥提交入库；本地 `.env` 加入 `.gitignore`）：
- `PORT`：默认 `3001`
- `HOST`：默认 `127.0.0.1`
- `DATABASE_URL`：PostgreSQL 连接串（例如 `postgresql://hr_owner:<password>@127.0.0.1:55432/hr_event_center`）
- `TEST_DATABASE_URL`：集成测试库连接串（默认指向 `hr_event_center_test`）
- `ENCRYPTION_KEY`：64 位十六进制（32 字节）AES-256-GCM 主密钥；生产环境必填，非生产环境若未设置使用固定本地开发默认密钥并输出启动警告。
- `ADMIN_TOKEN`：可选；留空则管理台控制面免密访问，配置后要求 `Authorization: Bearer <ADMIN_TOKEN>`。
- `WEBHOOK_ALLOW_PRIVATE_URLS`：默认 `true`（本机及内网服务如 Aira / EC 联调需要访问内网/localhost 地址）。
- `SERVE_STATIC`：可选；当 `apps/web/dist` 存在且未禁用时托管静态管理台页面（SPA fallback 到 `index.html`，排除 `/api/*`、`/mcp`、`/health`）。

### 3.2 统一错误响应与状态码映射
所有 `/api/v1/*` 错误均返回：
```json
{
  "error": {
    "code": "SCHEMA_VALIDATION_FAILED",
    "message": "可读错误说明",
    "details": [],
    "requestId": "req_01J..."
  }
}
```
状态码映射：
- `UNAUTHORIZED` → `401`
- `FORBIDDEN` → `403`
- `NOT_FOUND` / `PARENT_NOT_FOUND` / `SCHEMA_NOT_FOUND` → `404`
- `LOOP_DETECTED` / `INVALID_CODE` / `SOURCE_IN_USE` / `INVALID_STATE` → `409`
- `SCHEMA_VALIDATION_FAILED` / `INVALID_CONFIG` / `INVALID_CATEGORY` / `INVALID_SAMPLE` / `INVALID_ARGUMENT` / `INVALID_LINEAGE` / `INVALID_PLUGIN` / `INVALID_CONSUMER` / `INVALID_TARGET` / `PLUGIN_NOT_SUPPORTED` / `BATCH_TOO_LARGE` / `SOURCE_DISABLED` → `400`
- 未捕获异常 → `500 INTERNAL_ERROR`（不泄漏堆栈或敏感密钥）

### 3.3 事件发布、幂等与防死循环（Data Plane）
1. **单条发布 `POST /api/v1/events/publish`**：
   - 鉴权：`Authorization: Bearer <source_api_key>`，校验 `event_sources.api_key_hash`，要求 `plugin_type = 'http_push'` 且 `status = 'ENABLED'`。
   - Header 兼容：`Idempotency-Key`、`X-Trace-Id`、`X-Parent-Id` 若存在，可与请求体对应字段合并（Header 优先）。
   - 查找 `event_definitions`（`status = 'ACTIVE'`），若定义绑定了 `source_id`，校验与当前调用事件源一致（不一致返回 `403 FORBIDDEN`）。
   - **幂等处理**：若传入 `idempotencyKey`，先查 `(source_code, event_type, idempotency_key)` 且 `is_replay = false` 的既有记录；命中则返回 `200 OK` 且 `deduplicated: true`（并发冲突捕获 PG `23505` 并回查返回同样结果）。
   - **Loop Guard**：若传入 `parentId`，先查父事件确定 `trace_id`，加载该 `trace_id` 下的事件列表，复用 `@hrmc/shared` 的 `guardLineage` 校验 `maxHops` 与 `(sourceCode, eventType)` 因果环路；违反返回 `409 LOOP_DETECTED`。
   - **Schema 校验**：复用 `@hrmc/shared` 的 `validatePayload` 按定义 `validation_mode`（`STRICT` / `WARN` / `NONE`）校验。
   - **路由与入队**：
     - 插入 `event_instances`；
     - 查出该事件下全部 `ACTIVE` 订阅且对应消费者为 `ACTIVE` 的记录；
     - 逐条运行 `@hrmc/shared` 的 `evaluateFilter(sub.filter_expr, data)`：
       - 返回 `false`：写 `event_deliveries`（`delivery_status = 'FILTERED_OUT'`，`last_error` 记录原因）；
       - 返回 `true`：生成标准 CloudEvents 1.0 JSON 作为 `delivered_payload_snapshot`，写 `event_deliveries`（`delivery_status = 'PENDING'`，`max_attempts = retryPolicy.maxAttempts`），并在落库成功后向 `pg-boss` 队列 `deliver-webhook` 投递任务 `{ deliveryId }`。
     - 返回 `202 Accepted` 及 `PublishResult`。
2. **批量发布 `POST /api/v1/events/publish:batch`**：
   - 请求体 `{ events: PublishRequest[] }`，超过 100 条返回 `400 BATCH_TOO_LARGE`，逐条执行并返回 `BatchPublishResult`（允许部分成功）。

### 3.4 异步 Webhook 投递与重试引擎（`deliveryWorker.ts` + `webhook.ts`）
- 启动时在 `pg-boss` 创建队列 `deliver-webhook` 并注册 worker。
- 执行单次投递时：
  1. 读取 `event_deliveries`、`event_subscriptions`、`event_consumers`（解密 `signing_secret_encrypted` 与可选 `sink_config_encrypted`）。若投递已是 `DELIVERED` / `FILTERED_OUT`，直接幂等跳过。
  2. 序列化 `delivered_payload_snapshot` 为 `rawBody`，生成秒级时间戳 `timestamp = Math.floor(Date.now() / 1000)` 与签名 `v1=<hex(HMAC-SHA256(signingSecret, `${timestamp}.${rawBody}`))>`。
  3. 发起 HTTP 请求（`method` 默认 `POST`，超时取 `sinkConfig.timeout ?? retryPolicy.timeoutMs ?? 8000`），附带标准头：
     - `Content-Type: application/cloudevents+json`
     - `X-HRMC-Delivery-Id`
     - `X-HRMC-Event-Id`
     - `X-HRMC-Event-Type`
     - `X-HRMC-Timestamp`
     - `X-HRMC-Signature`
     - `X-HRMC-Attempt`
  4. 将本次尝试写入 `event_delivery_attempts`（`response_body` 截断保留前 4096 字符），累加 `attempt_count`。
  5. 结果分类：
     - `200 / 201 / 202 / 204`：`delivery_status = 'DELIVERED'`，`next_retry_at = NULL`，`last_error = NULL`。
     - `400 / 401 / 403 / 404`：直接置为 `DLQ`（配置/契约错误不重试）。
     - `408 / 429 / 5xx` 或网络错误/超时：
       - 若 `attempt_count < max_attempts`：按 `delaySec = Math.max(1, Math.round(initialDelaySec * (backoffMultiplier ** (attempt_count - 1))))` 计算退避（测试环境下允许通过 `retry_policy.initialDelaySec = 0` 或小数秒快速触发重试），更新 `delivery_status = 'RETRYING'` 与 `next_retry_at`，并调用 `boss.send('deliver-webhook', { deliveryId }, { startAfter: delaySec })` 重新调度。
       - 若 `attempt_count >= max_attempts`：更新 `delivery_status = 'DLQ'`，`next_retry_at = NULL`。
- **手动重试**：`POST /api/v1/deliveries/:deliveryId/retry` 仅允许 `DLQ` 或 `FAILED` 状态；若 `attempt_count >= max_attempts`，将 `max_attempts` 置为 `attempt_count + 1`，状态重置为 `PENDING` 并立即入队 `deliver-webhook`。

### 3.5 内置 MCP Server（`POST /mcp`）
- 使用 `@modelcontextprotocol/sdk` 的 `McpServer` + `StreamableHTTPServerTransport`（无状态模式：`sessionIdGenerator: undefined`），按请求创建传输并在响应结束时清理，零内存泄漏。
- 鉴权：`Authorization: Bearer <consumer_mcp_api_key>` → 查 `event_consumers.mcp_api_key_hash`：
  - 缺失或无效 Key → `401` JSON 错误；
  - `consumer_type !== 'AGENT'` 或 `status !== 'ACTIVE'` → `403` JSON 错误。
- 注册 2 个 Resources：
  - `hrmc://catalog/events`（需 `catalog:read`）
  - `hrmc://catalog/events/{eventType}`（需 `catalog:read`）
- 注册 3 个 Tools（所有调用均写 `audit_logs`）：
  - `list_event_catalog({ category?, keyword? })`（需 `catalog:read`）
  - `get_event_schema({ eventType, version? })`（需 `catalog:read`）
  - `publish_event({ eventType, data, subject?, idempotencyKey?, parentId? })`（需 `event:publish`，且校验 `event_definitions` 绑定的事件源 `code === consumer.code`、`plugin_type === 'mcp'`、`status === 'ENABLED'`，然后走 `ingestService` 完整落库与 Webhook 扇出）。
- 权限不足或参数校验失败时返回清晰 MCP 错误响应（`isError: true` + 明确错误码与提示），并写审计日志。

### 3.6 控制面 REST API 与前端 `HttpApiClient` 对接
1. 完整实现 `detailed-design.md` 2.4 节全部端点，同时补充前端高频需要的接口：
   - `GET /api/v1/bootstrap`：返回 `{ state: RuntimeState, meta: { mode: 'http', supportedSourcePlugins: ['http_push', 'mcp'], adminAuthRequired: boolean } }`，一次加载全部页面状态；其中 `instances` 默认返回最近 200 条、`deliveries` 返回关联投递及按 `attempt_no` 排序的 `attempts`、`auditLogs` 返回最近 200 条。
   - `POST /api/v1/sources/:id/rotate-key`：轮换 `http_push` / `mcp` 源的 API Key，仅响应体返回一次明文 Key，数据库仅存 `api_key_hash` 与 `api_key_prefix`。
   - `POST /api/v1/consumers/:id/rotate-secret`：支持 `{ kind: 'signing' | 'mcp' }`，仅响应体返回一次明文密钥。
   - `POST /api/v1/events/:id/playground`：支持 `{ data, schemaVersion?, subject?, idempotencyKey?, parentId?, send?: boolean }`；`send=false` 返回 `Preview`（Dry-Run），`send=true` 直接以该事件绑定源的身份执行真实发布并返回 `{ preview, publishResult }`。
   - `POST /api/v1/mcp/simulate/tool` 与 `POST /api/v1/mcp/simulate/resource`：管理台模拟器调用，复用 `mcp/handlers.ts` 真实校验与审计落库。
2. **密码/敏感配置更新规则**：
   - 更新事件源或订阅时，如果客户端提交的 `secret` / `password` 字段值为脱敏占位符 `'••••••••'` 或未传，则保留数据库已有密文不被覆盖。
3. **前端 `apps/web` 改动最小且干净**：
   - `apps/web/src/api/httpClient.ts` 实现 `ApiClient`：
     - 内存维护最新 `RuntimeState` 快照，初始化自动请求 `GET /api/v1/bootstrap` 通知订阅组件；
     - 每次写操作成功后自动同步刷新快照；
     - 当快照中存在 `PENDING` 或 `RETRYING` 状态的投递时，每 2 秒温和轮询一次 `/api/v1/bootstrap` 直至全部进入终态（`DELIVERED` / `DLQ` / `FAILED` / `FILTERED_OUT`）。
     - 若后端返回 `401 UNAUTHORIZED`，触发轻量 Token 输入提示并将用户输入的管理员 Token 存入 `sessionStorage` 自动附带 `Authorization: Bearer <token>`。
   - `apps/web/src/api/client.ts`：
     - 读取 `import.meta.env.VITE_API_MODE`（默认 `'http'`；设为 `'mock'` 时使用原有 `MockEngine`）。
     - 导出 `apiMode`、支持查询当前模式与 `supportedSourcePlugins`。
   - `apps/web/src/App.tsx`：
     - `http` 模式下顶栏徽章显示 `实时服务 · PostgreSQL`，将「重置演示数据」替换为「刷新数据」按钮（并按需展示管理员 Token 设置入口）；`mock` 模式保持原样。
   - `apps/web/src/pages/SourcesPage.tsx`：
     - 仅在下拉框中展示当前模式支持的事件源插件（`http` 模式下仅显示 `http_push` 与 `mcp`，不显示未实现的 `feishu_ws`）。
   - `apps/web/src/pages/McpHubPage.tsx`：
     - 修复 `s.definitions[0]` 在空状态或首屏加载瞬间的潜在空指针访问；在 `http` 模式下展示真实 `/mcp` 接入提示。

### 3.7 初始种子数据（`apps/server/src/db/seed.ts`）
幂等脚本（按 `code` / `event_type` 判重，重复执行不报错不重复插）：
- **事件源（2 个）**：
  - `ec-core`（EC 员工中心，`SERVICE`，`http_push`，`ENABLED`）
  - `agent-aira`（Aira HR Agent，`AGENT`，`mcp`，`ENABLED`）
- **事件定义（2 个，含 Schema 版本与示例）**：
  - `ec.onboarding.milestone.reminder`（入职管理，`v1` & `v2`，`activeSchemaVersion = 'v2'`）
  - `aira.probation.followup.created`（Agent 派生，`v1`）
- **消费者（4 个）**：
  - `agent-aira`（`AGENT`，`mcpScopes: ['catalog:read', 'event:publish']`）
  - `agent-it`（`AGENT`，`mcpScopes: ['catalog:read']`）
  - `agent-care`（`AGENT`，`mcpScopes: ['catalog:read']`）
  - `sys-payroll`（`SERVICE`，`mcpScopes: []`）
- **订阅（3 个）**：
  - `agent-aira` 订阅 `ec.onboarding.milestone.reminder`（全量）
  - `agent-it` 订阅 `ec.onboarding.milestone.reminder`（CEL：`data.milestone == 'DAY_1'`）
  - `agent-care` 订阅 `aira.probation.followup.created`（全量）
- 执行 `npm run db:seed -w @hrmc/server` 时，如为首次签发本地测试密钥，打印脱敏提示或一次性 dev Key 到终端（方便本地 curl / MCP Client 调试）。

---

## 4. 验收与验证命令

以下检查命令必须全部通过：
1. `npm run typecheck`（覆盖 `@hrmc/shared`、`@hrmc/server`、`@hrmc/web`）
2. `npm run test -w @hrmc/shared`（既有 56 个共享引擎与原型测试全部通过）
3. `npm run test -w @hrmc/server`（加密/HMAC 单元测试 + 基于真实 PostgreSQL `hr_event_center_test` 的数据面/Webhook 重试与 DLQ/控制面/MCP Streamable HTTP 端到端集成测试全部通过）
4. `npm run build`（`@hrmc/server` 与 `@hrmc/web` 生产构建均成功）
