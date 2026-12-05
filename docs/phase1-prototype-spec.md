# Phase 1 交互式前端原型实现规范（Option A · 可演进 Monorepo）

> 角色分工：Antigravity (Architect & Reviewer) 负责规范定义与代码评审；Codex 负责工程实现与自测验证。  
> 关联设计文档：[architecture.md](./architecture.md) · [detailed-design.md](./detailed-design.md)

---

## 1. 目标与范围

初始化 `hr-message-center` 真实 Monorepo 工程（`packages/shared` + `apps/web`），交付一套**开箱即用、零外部数据库依赖、高保真可交互**的 HR 消息/事件中心管理后台原型：

1. **零浪费演进**：所有领域类型、Schema 校验、CEL 过滤、敏感字段脱敏/裁剪引擎、插件配置 Schema 与 API 接口契约全部按真实生产标准设计；前端通过统一 `apiClient` 调用内置 Mock 引擎（`localStorage` 持久化 + 一键重置），后续接入 `apps/server` 时无需重写页面。
2. **真实 HR + 多 Agent 业务闭环演示**：开箱预置完整示例数据，支持在浏览器中完整演示并交互操作：
   - **上游事件源**：`ec-core`（EC 员工中心 HTTP Push）、`feishu-hr`（飞书开放平台长连接）、`agent-aira`（Aira 派生事件 MCP 源）、`kafka-hr-legacy`（存量 Kafka 外部源，停用态）。
   - **事件目录**：`ec.onboarding.milestone.reminder`（入职 180 天周期提醒 + 人员列表）、`feishu.approval.instance.changed`（飞书审批变更）、`feishu.hr.employee.changed`（飞书人事异动）、`aira.onboarding.risk.detected`（Aira 入职风险预警派生事件）。
   - **消费者与订阅**：`agent-aira`（Aira HR Agent，实时订阅入职提醒并异步回写）、`agent-it`（IT 资产 Agent，CEL 过滤 `data.milestone == 'DAY_1'` + 字段脱敏）、`agent-care`（关怀督办 Agent，订阅 Aira 派生风险事件）、`sys-payroll`（薪酬系统，Digest 聚合窗口订阅飞书人事异动）。
   - **多 Agent 完整链路与 DLQ**：预置一条跨系统、跨多 Agent 的完整因果链路（`EC → Aira(回调成功) → 派生事件(hop=1) → 关怀 Agent`），以及一条处于 `DLQ` 状态的失败投递供体验一键重试。

---

## 2. 工程架构与技术约束

### 2.1 包管理与目录结构
本机已安装 `Node.js v24` 与 `npm v11`（无全局 `pnpm`），采用 **npm workspaces** 保证零额外安装成本：

```text
hr-message-center/
├── package.json                        # root npm workspaces: ["packages/*", "apps/*"]
├── tsconfig.base.json                  # shared strict TypeScript config
├── .gitignore
├── docs/                               # 已有设计文档（Codex 禁止修改已有文档）
├── packages/
│   └── shared/
│       ├── package.json                # @hrmc/shared
│       ├── tsconfig.json
│       ├── vitest.config.ts
│       └── src/
│           ├── index.ts
│           ├── types.ts                # 严格对齐 detailed-design.md 的所有领域模型与 API DTO
│           ├── plugins.ts              # EventSource & EventSink 插件描述与 JSON Schema 表单定义
│           ├── engine/
│           │   ├── schemaValidator.ts  # 基于 ajv (+ ajv-formats) 的 JSON Schema 校验
│           │   ├── filterEvaluator.ts  # 基于 @marcbachmann/cel-js 的安全 CEL 过滤求值器（禁止 eval）
│           │   ├── transformer.ts      # 字段白名单裁剪(ALLOWLIST)与掩码脱敏(REDACT)，支持数组路径如 employees[].hrbpId
│           │   └── loopGuard.ts        # correlationId / causationId / hopCount 防死循环校验
│           └── __tests__/
│               ├── engine.test.ts      # 校验、CEL、脱敏、防循环单元测试
│               └── mockFlow.test.ts    # 端到端 Mock 引擎发布→路由→回调→重放→MCP 测试
└── apps/
    └── web/
        ├── package.json                # @hrmc/web (React 18 + Vite + Ant Design 5)
        ├── tsconfig.json
        ├── vite.config.ts
        ├── index.html
        └── src/
            ├── main.tsx
            ├── App.tsx                 # Layout + 左侧导航 + 顶部环境提示("Mock 交互原型模式" + 一键重置数据)
            ├── theme.ts                # 企业级清爽亮色 AntD 5 主题（Slate/Indigo，清晰语义色）
            ├── api/
            │   ├── client.ts           # 统一 ApiClient 接口（与 detailed-design.md REST/MCP 契约一一对应）
            │   ├── seedData.ts         # 预置的 EC/飞书/Kafka/Aira/多Agent 真实业务数据
            │   └── mockEngine.ts       # 可交互内存+localStorage 引擎（完整串联 shared/engine 真实计算）
            ├── components/
            │   ├── SchemaConfigForm.tsx    # 基于 AntD 5 Form 的通用 JSON Schema 动态表单渲染器
            │   ├── VisualSchemaEditor.tsx  # 事件参数可视化字段表格编辑器（支持嵌套/数组/枚举/PII）↔ JSON Schema 双向同步
            │   ├── StatusBadge.tsx         # 统一语义状态与类型徽章（AGENT/SYSTEM/BOT, REALTIME/DIGEST, SHADOW, DLQ 等）
            │   └── JsonCodeBlock.tsx       # 轻量格式化 JSON 展示与一键复制组件
            └── pages/
                ├── OverviewPage.tsx        # 1. 总览看板
                ├── SourcesPage.tsx         # 2. 事件源管理（动态表单 + 测试连接 + 热启停 + 密钥轮换）
                ├── EventsPage.tsx          # 3. 事件目录、参数 Schema 版本管理 & Event Playground 调试台
                ├── SubscriptionsPage.tsx   # 4. 消费者 & 订阅中心（CEL 试跑、脱敏预览、Digest、Shadow、审批）
                ├── TracePage.tsx           # 5. 链路追踪树、投递明细、DLQ 重试与历史批量重放
                └── McpHubPage.tsx          # 6. 内置 MCP Server 接入配置 & 5 个 Tools 交互模拟器
```

### 2.2 关键技术约束
- **依赖精简可靠**：
  - `packages/shared`：`ajv`、`ajv-formats`、`@marcbachmann/cel-js`（若安装或 ESM 兼容存在问题，可写一个纯 TS 零依赖安全 CEL 子集解析器，严格禁止 `eval` / `new Function`）、`vitest`。
  - `apps/web`：`react`、`react-dom`、`react-router-dom`、`antd`、`@ant-design/icons`、`vite`、`@vitejs/plugin-react`。
  - **不使用 `@rjsf/antd`**（规避 peer dependency 冲突与样式割裂），改为自研轻量 `SchemaConfigForm.tsx` 基于原生 AntD 5 渲染 `string`、`secret/password`、`number`、`boolean`、`enum`、`string[]`、`object` 类型字段。
- **零外部运行时依赖**：执行 `npm run dev --workspace=@hrmc/web` 即可直接打开浏览器完整交互，无需 PostgreSQL / Docker。
- **禁止修改既有文档**：不要改动 `docs/spec.md`、`docs/architecture.md`、`docs/detailed-design.md`、`docs/phase1-prototype-spec.md`。

---

## 3. 页面与交互功能规格（6 大模块）

### 3.1 全局壳层与视觉规范
- **设计风格**：企业级轻量中台风格（清爽亮色、左侧固定深灰/白侧边栏 + 顶部精简页头、卡片圆角 `8px`、关键 ID/耗时使用等宽字体 `tabular-nums`）。
- **全局顶栏**：显示当前模式徽章 `Mock 原型引擎（数据已持久化到本地）` + `重置演示数据` 按钮（确认后恢复初始种子数据）+ 快捷跳转到 `Event Playground`。
- **响应式与空态**：所有表格支持搜索与筛选，所有破坏性操作带二次确认，操作成功后给清晰 AntD `message` 反馈。

### 3.2 模块 1：总览看板（`/`）
- **核心指标卡（4~5 张）**：活跃事件源数、活跃事件定义数、生效订阅数（拆分 Agent / 业务系统）、近 24h 投递成功率、DLQ 待处理数（可点击直达 DLQ 筛选视图）。
- **核心业务链路速览**：展示「近期事件实例流（含 `hopCount`、来源、匹配订阅数、Agent 回调闭环状态）」与「快捷演练卡片」（如“一键模拟 EC 发送入职 90 天提醒”直达 Playground）。

### 3.3 模块 2：事件源管理（`/sources`）
- 列表展示：`code`、`name`、`sourceKind`（`SYSTEM`/`SAAS`/`AGENT`/`MQ`）、`pluginType`、状态（`ENABLED`/`DISABLED`/`ERROR`）、最近健康检查时间、操作栏。
- **新建 / 编辑事件源抽屉**：
  - 选择插件类型（`http_push`、`feishu_ws`、`kafka_consumer`、`mcp`）后，通过 `SchemaConfigForm` **自动渲染对应的配置表单**（如飞书长连接自动呈现 `appId`、`appSecret`（密文框）、`subscribeEvents`（标签数组）；Kafka 自动呈现 `brokers`、`topic`、`groupId`、`saslEnabled`）。
  - 创建 `http_push` / `mcp` 源时自动生成一次性脱敏展示的 `apiKey`。
- **交互动作**：`测试连接`（模拟 400ms 校验并返回连通性详情）、`启用/停用` 热切换、`轮换 API Key`。

### 3.4 模块 3：事件目录、参数 Schema 与 Event Playground（`/events`）
- **左侧/主列表**：按分类（`onboarding`、`approval`、`org`、`agent_derived`）与关键词搜索；展示 `eventType`、中文名、所属事件源、当前版本、校验模式（`STRICT`/`WARN`/`NONE`）、敏感等级（`PUBLIC`/`INTERNAL`/`CONFIDENTIAL`）、订阅数。
- **事件详情与参数 Schema 编辑（抽屉或详情视图）**：
  - 展示面向业务与 Agent 的语义说明 `description` 与历史版本列表（如 `v1`、`v2`），支持点击「发布新版本」。
  - **`VisualSchemaEditor`（核心亮点）**：
    - Tab 1（可视化字段表格）：按行添加/编辑/删除参数字段，支持字段路径（含嵌套与数组子字段如 `employees[].empId`）、类型（`string`/`number`/`boolean`/`enum`/`object`/`array`）、必填开关、PII 敏感标记、字段业务说明；
    - Tab 2（JSON Schema 源码）：与可视化表格**实时双向同步**，支持 JSON 语法校验；
    - Tab 3（示例 Payload）：展示/编辑 `samplePayload`。
- **Event Playground（在线调试台，可作为事件详情的独立 Tab 或子页）**：
  - 选择事件后自动填充 `samplePayload`，可自由编辑 `subject`、`idempotencyKey`、`causationId` 及 JSON 数据；
  - 按钮 1：**试跑校验与路由预览（Dry-Run）**——真实运行 `schemaValidator`、`filterEvaluator`、`transformer`，清晰列出校验结果、命中的每个订阅、被 CEL 过滤掉的订阅原因，以及**裁剪/脱敏前后对比报文**；
  - 按钮 2：**模拟真实发布**——真实执行 `mockEngine.publishEvent()`，生成新的 `evt_...` 实例与 `dlv_...` 投递单（含自动模拟 Aira 异步回调或 Digest 入桶），并给出“查看本次链路追踪”跳转链接。

### 3.5 模块 4：消费者与订阅中心（`/subscriptions`）
- **Tab 1：消费者 / Agent 注册表**
  - 列表区分 `AGENT` / `SYSTEM` / `BOT`；展示负责人、限流配置、`mcpScopes` 权限标签、状态。
  - 支持新建/编辑消费者、勾选 `mcpScopes`（`catalog:read`、`event:publish`、`history:read`、`delivery:callback`）、一键轮换 Webhook 签名密钥与 MCP Key。
- **Tab 2：订阅与路由规则**
  - 列表展示：订阅名、消费者（含类型徽章）、目标事件、投递端（`webhook`/`feishu_bot`/`kafka_producer`）、投递模式（`REALTIME`/`DIGEST`）、影子模式标记、状态（`ACTIVE`/`PAUSED`/`PENDING_APPROVAL`）。
  - **新建 / 编辑订阅抽屉**：
    1. 基础绑定：消费者 + 事件 + 投递端插件（由 `SchemaConfigForm` 动态渲染 `sinkConfig`）；
    2. **CEL 过滤规则 + 即时试跑**：输入如 `data.milestone == 'DAY_1'`，点「用事件示例试跑」立即反馈 `true / false` 或语法错误；
    3. **HR 敏感字段裁剪 / 脱敏**：选择 `NONE` / `ALLOWLIST`（白名单保留字段） / `REDACT`（指定字段脱敏为 `***`），点击「预览出站报文」实时看到脱敏后的 JSON；
    4. **投递模式**：切换 `REALTIME` 或 `DIGEST`（配置 `INTERVAL` / `CRON`、`groupBy` 分组键、`maxBatchSize`）；
    5. 重试策略（最大次数、初始延迟、超时时间）与 **Shadow 影子模式开关**。
  - 快捷操作：审批通过/拒绝（对 `PENDING_APPROVAL` 生效）、暂停/恢复。

### 3.6 模块 5：链路追踪与重放中心（`/traces`）
- **Tab 1：事件实例与多 Agent 传播链路**
  - 支持按 `eventType`、`sourceCode`、`subject`、`correlationId` 检索；
  - 点击任意事件打开**链路追踪详情抽屉**：
    - **跨系统/多 Agent 因果链路树**：基于 `correlationId` 与 `causationId` 清晰渲染父子节点（如 `Root(hop=0) EC 入职提醒` → `Child(hop=1) Aira 派生的入职风险预警`），标明每个节点的事件类型、来源、耗时；
    - **投递与 Agent 异步回调明细**：展示每个订阅的 `deliveryStatus`（`DELIVERED`/`DLQ`/`FILTERED_OUT`）、`callbackStatus`（`SUCCEEDED`/`PROCESSING`/`NONE`）、**Agent 回写摘要 JSON**（如“已推送 3 位 HRBP”）、脱敏后的实际出站报文快照、以及 `event_delivery_attempts` 尝试历史；
    - 支持直接对单条事件点击 **「单条重放」**（可勾选“仅以影子模式重放”）或对失败投递点击 **「立即重试」**。
- **Tab 2：死信队列（DLQ）与批量重放**
  - 专门筛选 `deliveryStatus === 'DLQ'` 或 `FAILED` 的投递单，查看 HTTP 状态码与错误信息；
  - 支持勾选多条进行**批量重试**，也提供「按事件类型 + 目标订阅批量重放历史事件」弹窗。

### 3.7 模块 6：MCP & Agent 接入中心（`/mcp`）
- **接入指南卡片**：自动生成可直接复制到 Agent 平台的 MCP Streamable HTTP 配置 JSON（含选中消费者的脱敏 Key 占位与 `POST /mcp` 地址）以及 2 个 Resources（`hrmc://catalog/events`、`hrmc://catalog/events/{eventType}`）预览。
- **交互式 MCP Tool 模拟器（5 个真实联动工具）**：
  - 选择模拟的 Agent 身份（如 `agent-aira` 或权限受限的 `agent-it`），真实校验其 `mcpScopes`；
  - 可交互调用全部 5 个 Tool：
    1. `list_event_catalog`
    2. `get_event_schema`
    3. `publish_event`（支持填入 `causationId`，真实触发链路派生；若连续派生导致 `hopCount > maxHops` 或循环触发，真实返回 `LOOP_DETECTED` 拦截结果！）
    4. `query_event_history`（真实按该 Agent 订阅权限过滤并对敏感字段脱敏！）
    5. `report_delivery_result`（真实更新某条 `dlv_...` 的 `callbackStatus` 与 `callbackSummary`，并在链路追踪页立即生效！）

---

## 4. 验收标准与验证命令

### 4.1 自动化验证命令
```bash
npm run typecheck
npm run test
npm run build
```

### 4.2 关键业务验收点
1. `packages/shared` 单元测试全部通过：
   - JSON Schema `STRICT` 拦截非法报文、`WARN` 放行并记录错误；
   - CEL 过滤对 `data.milestone == 'DAY_1'` 等条件准确求值，非法表达式返回明确错误且不使用 `eval`；
   - `ALLOWLIST` 与 `REDACT` 正确处理嵌套路径及数组路径（如 `employees[].hrbpId`、`employees[].email`）；
   - `loopGuard` 正确递增 `hopCount` 并在超过 `maxHops` 或检测到同链路循环时拒绝发布；
   - `mockEngine` 完整跑通：EC 发布 → 路由匹配 + 脱敏 → Aira 回调 → Aira 通过 MCP 派生事件 → 下游订阅 → DLQ 重试。
2. `apps/web` TypeScript 零报错、`vite build` 构建成功，6 个模块页面均可交互操作且状态可持久化/重置。
3. 既有设计文档 `docs/*.md` 未被修改。
