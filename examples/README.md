# HR Event Center 示例

| 示例 | 从仓库根目录运行 | 可以观察到什么 |
| --- | --- | --- |
| [员工首日入职](./onboarding-e2e/README.md) | `npm run example:onboarding` | 一份两人入职名单经 HTTP Push 进入 Event Center，Aira 用 MCP 创建两份待办，CEL 只将其中一份投递给导师。 |

需要本地 PostgreSQL。运行 `npm run example:onboarding:ui` 可在管理台检查同一次运行的链路和 MCP 审计。
