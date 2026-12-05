# 员工首日入职

员工中心通过一次 HTTP Push 发布两名新员工的 `DAY_1` 入职名单。Event Center 按已发布的 JSON Schema 做 STRICT 校验，由 pg-boss 投递带 HMAC-SHA256 签名的 CloudEvents 1.0 Webhook。四个 Agent 都在本机监听 HTTP，各自把业务动作记录为内存回执。

| 员工 | 部门 | Aira 创建的待办 | 下游回执 |
| --- | --- | --- | --- |
| E200101 林悦 | 产品研发部 | HIGH，核心研发岗位 | IT 分配设备、HRBP 关怀面谈、技术导师结对 |
| E200102 陈舟 | 客户成功部 | MEDIUM，常规入职 | IT 分配设备、HRBP 关怀面谈 |

入职契约提供 `departmentName`，示例据此识别核心研发岗位。IT 的一条批量回执包含两人的设备分配。导师订阅的 CEL 表达式为 `data.riskLevel == 'HIGH'`，陈舟的导师投递记录为 `FILTERED_OUT`，HTTP 尝试次数为零。

```mermaid
sequenceDiagram
    participant EC as 员工中心
    participant C as Event Center
    participant A as Aira HR Agent
    participant I as IT 资产 Agent
    participant H as 关怀督办 Agent
    participant M as 导师分配 Agent
    EC->>C: HTTP Push · DAY_1 · 两名员工
    C->>A: 签名 Webhook · 入职名单
    A-->>C: 验签通过 · 202 Accepted
    C->>I: DAY_1 命中 · 准备两套设备
    A->>C: MCP list_event_catalog → get_event_schema
    A->>C: MCP publish_event · 林悦 HIGH · parentId = 根事件 ID
    A->>C: MCP publish_event · 陈舟 MEDIUM · parentId = 根事件 ID
    C->>H: 两份关怀面谈待办
    C->>M: 一份 HIGH 级导师分配待办
    Note over C,M: MEDIUM 的导师路由记录为 FILTERED_OUT
```

## 一键运行

在仓库根目录执行。使用项目已有的 npm 依赖和 Node.js 22.13+。参考根目录 `.env.example`，在 `.env` 中将 `DATABASE_URL` 指向可用的 PostgreSQL 数据库。该用户需要创建 Schema 和执行项目初始迁移的权限。

```sh
npm run example:onboarding
```

默认模式绑定本机随机端口，使用随机管理员 token 和独立的业务、队列 Schema。它运行项目的迁移与种子程序，并为导师新增消费者与订阅。验证结束或收到 Ctrl+C、SIGTERM 时，依次关闭 Agent、MCP 客户端、Event Center 和连接池，再清理本次 Schema。

```sh
npm run example:onboarding:ui
npm run example:onboarding -- --ui --port 3100
npm run example:onboarding -- --help
```

`--ui` 与 `--keep-alive` 等效。默认监听 `127.0.0.1:3099`，允许免密查看。此模式会以 `VITE_API_MODE=http` 构建管理台，再由 Event Center 托管 `apps/web/dist`。验证通过后，打开终端打印的链路链接，在「MCP 接入中心」查看审计。按 Ctrl+C 退出。

## 连接已有服务

```sh
npm run example:onboarding -- --server-url http://127.0.0.1:3001
```

也可以设置 `EVENT_CENTER_URL`。控制面开启鉴权时设置 `ADMIN_TOKEN` 或传入 `--admin-token`，命令行值优先。示例先访问 `/health`。Event Center 需要能访问运行示例的 `127.0.0.1`，并开启 `WEBHOOK_ALLOW_PRIVATE_URLS=true`。

此模式创建或复用 `ex-ec-core`、四个 `ex-agent-*` 消费者、`ex-agent-aira` 事件源，以及 `ex.onboarding.milestone.reminder` 和 `ex.probation.followup.created` 两个事件定义。订阅绑定在这些资源之间。重复运行会轮换示例凭证、更新订阅回调地址，并用新的入职批次生成一条独立链路。请在同一外部服务上串行运行，以免两个进程同时更新同一订阅。示例退出后，本地回调端口关闭，外部服务保留事件、回执状态及审计。

## 终端输出节选

以下 ID 和耗时为示意值。实际报告读取追踪与审计 API，并用投递 ID 逐条关联本地验签回执。设置 `NO_COLOR=1` 可关闭终端颜色。

```text
traceId trace_…
`-- ec.onboarding.milestone.reminder · evt_root · hopCount 0
    +-- agent-aira · DELIVERED · HTTP 202 · 3 ms · HMAC ✓ · 接收入职名单，按部门为 2 名员工创建跟进待办
    +-- agent-it · DELIVERED · HTTP 202 · 2 ms · HMAC ✓ · 林悦（E200101）分配电脑、工牌和 VPN 账号；陈舟（E200102）分配电脑、工牌和 VPN 账号
    +-- aira.probation.followup.created · E200101 HIGH · evt_high · hopCount 1
    |   +-- agent-care · DELIVERED · HTTP 202 · 2 ms · HMAC ✓ · 为 HRBP BP021 安排 E200101 的入职关怀面谈
    |   `-- agent-mentor · DELIVERED · HTTP 202 · 3 ms · HMAC ✓ · 为 E200101 分配技术导师并安排首次结对
    `-- aira.probation.followup.created · E200102 MEDIUM · evt_medium · hopCount 1
        +-- agent-care · DELIVERED · HTTP 202 · 2 ms · HMAC ✓ · 为 HRBP BP048 安排 E200102 的入职关怀面谈
        `-- agent-mentor · FILTERED_OUT · 无 HTTP 调用 · CEL 返回 false · data.riskLevel == 'HIGH'

── 本次 MCP 审计 ──
2026-12-05T09:00:01.041Z agent-aira list_event_catalog OK
2026-12-05T09:00:01.046Z agent-aira get_event_schema OK
2026-12-05T09:00:01.053Z agent-aira publish_event OK
2026-12-05T09:00:01.059Z agent-aira publish_event OK

验收通过 · 3 个事件 · 5 次签名投递 · 1 次 CEL 过滤 · 4 次 MCP 工具调用
```

脚本每 100 ms 查询根事件的 trace，等待 Aira 异步任务完成及所有投递进入终态，等待上限约 20 秒。它核对两个子事件的父 ID、跳数、风险等级、每条投递和本地回执，再核对本次 Aira 的四条成功审计。失败时进程返回非零退出码，并报告失败的投递、工具或断言。

## 离线检查

```sh
npm run typecheck
npx vitest run examples/onboarding-e2e/__tests__/onboardingE2e.test.ts
npm run test -w @hrmc/shared
```
