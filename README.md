# HR Event Center

轻量化、**Agent-Native** 的 HR 跨系统事件中心。面向内部业务系统与 AI Agent 上下游协同，采用 **单应用 + 单 PostgreSQL** 的极简架构，零 Kafka / Redis / MongoDB 依赖，提供事件契约治理、CEL 路由扇出、可靠异步 Webhook 投递、内置 MCP Server 与可视化管理后台。

## 核心特性

- **极简架构（Zero Heavy Infra）**：Fastify + PostgreSQL + `pg-boss`（基于 `SKIP LOCKED`），单库完成元数据管理、事件持久化、异步投递队列、指数退避重试与死信队列（DLQ）。
- **契约驱动（CloudEvents 1.0 + JSON Schema）**：
  - 所有入站事件统一归一化为 CloudEvents 1.0 信封，并扩展 `traceid`、`parentid`、`hopcount` 链路属性。
  - 支持可视化参数 Schema 编辑、JSON 自动推导、多版本管理（`v1` / `v2`）以及 `STRICT` / `WARN` / `NONE` 三级校验策略。
- **灵活路由与可靠投递**：
  - 支持安全无 `eval` 的 CEL 过滤表达式与在线试跑预览。
  - 统一通过 HTTP Webhook 投递，附带 `X-HRMC-*` 标准头与 `v1=<HMAC-SHA256>` 签名；支持 `200/201/202/204` 确认、`4xx` 直入 `DLQ`、`408/429/5xx` 与超时指数退避重试、单条重试及历史事件重放。
- **Agent-Native 原生能力**：
  - **内置 MCP Server（Streamable HTTP `POST /mcp`）**：仅面向 `AGENT` 类型消费者开放，按 `catalog:read` / `event:publish` 细粒度鉴权，提供 2 类只读 Resources 与 3 个核心 Tools（`list_event_catalog`、`get_event_schema`、`publish_event`），全量审计入库。
  - **防死循环保护（Loop Guard）**：自动继承 `traceId`、累加 `hopCount`，超限（默认 `maxHops = 5`）或检测到同源同类型因果环路时直接拦截（`409 LOOP_DETECTED`）。
- **可扩展插件体系**：基于 `EventSourcePlugin` / `EventSinkPlugin` 接口注册，当前内置 `http_push`、`mcp` 事件源与 `webhook` 投递端，后续可按需平滑扩展飞书长连接、Kafka 等插件。
- **一体化管理后台**：基于 React 18 + Ant Design 5，支持运行总览、事件源管理、事件目录与 Event Playground、消费者与订阅中心、全链路追踪与重放、MCP 接入调试中心；生产构建后由后端单进程直接托管。

## 总体架构

```mermaid
flowchart LR
    subgraph Upstream["上游事件生产方"]
        SVC["业务系统 (如 EC 员工中心)<br/>HTTP Push API"]
        AGENT_UP["上游 AI Agent (如 Aira)<br/>MCP publish_event"]
    end

    subgraph Core["HR Event Center（单体轻量化服务）"]
        INGEST["接入层<br/>HTTP Push / 内置 MCP Server<br/>Schema 校验 · 幂等 · Loop Guard"]
        PG[("PostgreSQL<br/>9 张核心表 + pg-boss 异步队列")]
        DISPATCH["路由与投递层<br/>CEL 过滤 · HTTP Webhook Sink<br/>HMAC 签名 · 指数重试 · DLQ"]
        UI["可视化管理后台 (React + AntD)"]
    end

    subgraph Downstream["下游消费方"]
        AGENT_DOWN["领域 AI Agent<br/>(Aira / IT / 关怀督办)"]
        BIZ["内部业务系统<br/>(薪酬 / 考勤 / 权限)"]
    end

    SVC --> INGEST
    AGENT_UP --> INGEST
    INGEST --> PG --> DISPATCH
    DISPATCH --> AGENT_DOWN
    DISPATCH --> BIZ
    AGENT_DOWN -.->|"派生事件 (MCP publish_event)"| INGEST
    UI <--> PG
```

## 目录结构

```text
hr-event-center/
├── apps/
│   ├── server/                 # @hrmc/server: Fastify + Drizzle ORM + pg-boss + MCP Server + Webhook Worker
│   └── web/                    # @hrmc/web: React 18 + Vite + Ant Design 5 管理后台（支持实时服务 / Mock 双模式）
├── packages/
│   └── shared/                 # @hrmc/shared: 共享领域模型、API 契约、AJV 校验、CEL 求值、Schema 推导、Loop Guard
├── docs/
│   ├── architecture.md         # 架构设计方案 (v2.1)
│   ├── detailed-design.md      # 数据库 DDL、REST OpenAPI、MCP 接口详细设计
│   ├── phase1-prototype-spec.md
│   └── phase2-backend-mcp-spec.md
├── .env.example
└── package.json                # npm workspaces 根配置
```

## 快速开始

### 环境要求

- Node.js `>= 22`（当前在 Node 24 LTS 验证）
- PostgreSQL `>= 16`（已在 PostgreSQL 18 验证）

### 1. 安装依赖与配置环境变量

```bash
npm install
cp .env.example .env
```

按需修改 `.env` 中的数据库连接串（以及可选的 `ENCRYPTION_KEY`、`ADMIN_TOKEN`）：

```env
PORT=3001
HOST=127.0.0.1
DATABASE_URL=postgresql://user:password@127.0.0.1:5432/hr_event_center
TEST_DATABASE_URL=postgresql://user:password@127.0.0.1:5432/hr_event_center_test
ENCRYPTION_KEY=
ADMIN_TOKEN=
WEBHOOK_ALLOW_PRIVATE_URLS=true
```

> 说明：`ADMIN_TOKEN` 留空时管理台控制面免密直连（适合本地与内网快速联调）；配置后所有控制面 `/api/v1/*` 接口要求 `Authorization: Bearer <ADMIN_TOKEN>`。数据面发布接口与 `/mcp` 始终独立校验各自的 Source API Key / Consumer MCP Key。

### 2. 初始化数据库与示例配置

先在 PostgreSQL 中创建目标库（如 `hr_event_center`），再执行迁移与幂等种子脚本：

```bash
npm run db:migrate
npm run db:seed
```

首次执行 `db:seed` 会预置 `ec-core`、`agent-aira`、`hr.onboarding.milestone.reached`、`hr.probation.followup.created` 及示例订阅，并在终端一次性打印生成的本地测试密钥（后续也可在管理台随时轮换）。

### 3. 启动运行

**方式 A：开发热更新模式（前后端分离，Vite 代理 `/api`、`/mcp`、`/health`）**

```bash
# 终端 1：启动后端 (默认 127.0.0.1:3001)
npm run dev:server

# 终端 2：启动前端 (默认 localhost:5173)
npm run dev:web
```

**方式 B：单进程一体化运行（后端直接托管前端构建产物）**

```bash
npm run build
npm run start -w @hrmc/server
# 访问 http://127.0.0.1:3001
```

**方式 C：纯前端离线原型模式（无需 PostgreSQL）**

```bash
VITE_API_MODE=mock npm run dev:web
```

## 接口与 MCP 接入示例

### 1. HTTP Push 发布事件

```bash
curl -X POST http://127.0.0.1:3001/api/v1/events/publish \
  -H "Authorization: Bearer <SOURCE_API_KEY>" \
  -H "Idempotency-Key: hr:onboarding:milestone:2026-12-05:DAY_90" \
  -H "Content-Type: application/json" \
  -d '{
    "eventType": "hr.onboarding.milestone.reached",
    "subject": "onboarding-180d-20261205",
    "data": {
      "milestone": "DAY_90",
      "triggerDate": "2026-12-05",
      "employees": [
        {
          "empId": "E100234",
          "name": "林悦",
          "departmentName": "产品研发部",
          "hireDate": "2026-06-08",
          "hrbpId": "BP021"
        }
      ]
    }
  }'
```

### 2. 下游 Webhook 验签约定

事件中心以 `Content-Type: application/cloudevents+json` 推送事件，附带请求头：

- `X-HRMC-Delivery-Id`、`X-HRMC-Event-Id`、`X-HRMC-Event-Type`、`X-HRMC-Attempt`
- `X-HRMC-Timestamp`（Unix 秒级时间戳）
- `X-HRMC-Signature`：`v1=<hex(HMAC-SHA256(signingSecret, timestamp + "." + rawBody))>`

### 3. AI Agent 接入内置 MCP Server

```json
{
  "mcpServers": {
    "hr-event-center": {
      "type": "streamable-http",
      "url": "http://127.0.0.1:3001/mcp",
      "headers": {
        "Authorization": "Bearer <AGENT_MCP_API_KEY>"
      }
    }
  }
}
```

内置工具与资源：
- Tools：`list_event_catalog`、`get_event_schema`、`publish_event`
- Resources：`hrmc://catalog/events`、`hrmc://catalog/events/{eventType}`

## 开发与测试命令

```bash
# 全工作区 TypeScript 类型检查
npm run typecheck

# 共享引擎单元测试 + 后端真库全链路集成测试（需配置 TEST_DATABASE_URL）
npm run test

# 生产构建（@hrmc/server + @hrmc/web）
npm run build
```

## 设计文档

- [架构设计方案 (v2.1)](./docs/architecture.md)
- [详细设计文档（DDL · OpenAPI · MCP）](./docs/detailed-design.md)
- [Phase 2 后端与 MCP 实现规范](./docs/phase2-backend-mcp-spec.md)
