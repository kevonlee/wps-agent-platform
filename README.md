# WPS 365 Agent Platform

基于 **Pi Agent Core** 的企业级 WPS 协作 Agent 服务平台（单部署实例 / 单 WPS 应用 / 单 Bot，不做多租户）。包含管理/运营/审计前端、可运行的 Node 后端、WPS 回调入口、配置发布、审批、MCP/Skill 热插拔和运行可视化。

设计文档：

- 总体设计：`docs/enterprise-wps-agent-platform-design.md`
- 后端设计：`docs/enterprise-wps-agent-platform-backend-design.md`
- 前端设计：`docs/enterprise-wps-agent-platform-frontend-design.md`

## 快速开始

要求：Node.js 22+（当前在 Node 24 验证）、pnpm 11+。

```bash
pnpm install
pnpm dev
```

- 后端 API：<http://localhost:3001>
- 前端开发服：<http://localhost:5173>（Vite 代理 `/api`、`/webhooks` 到 3001）
- 首次启动会在 `apps/server/data/platform.sqlite` 初始化演示数据；删除 `apps/server/data/` 后可重置。

也可以直接构建并由后端托管静态前端：

```bash
pnpm build
pnpm start        # http://localhost:3001
```

### 演示账号

所有账号默认密码：`Admin@123`。

| 邮箱 | 角色 |
|---|---|
| `admin@wps.local` | 平台管理员 |
| `appadmin@wps.local` | 应用管理员 |
| `dev@wps.local` | Agent 开发者 |
| `ops@wps.local` | 运营人员 |
| `auditor@wps.local` | 审计员 |

## 当前可运行能力

- **WPS 入站**
  - `/webhooks/wps/challenge`：challenge 回显
  - `/webhooks/wps/event`：事件订阅签名校验（HMAC-SHA256）、AES-CBC/PKCS7 解密、入站去重、Outbox
  - `/webhooks/wps/callback`：卡片回调 / KSO-1 验签 / 审批决策
  - `/webhooks/wps/bot`：机器人消息回调
  - 本地演示：`POST /api/v1/dev/simulate-message`（管理台“总览/运行记录”页面也可发起）
- **配置管理**
  - WPS App / Bot 配置、连接检查、密钥引用与轮换（只保存指纹，不返回明文）
  - Agent Studio：草稿版本、校验、测试对话、系统提示词、模型路由、工具白名单、Skill 绑定、限额
  - 配置发布：`CANDIDATE → CANARY → ACTIVE → ARCHIVED`，支持按 `conversation_key` 灰度、激活、回滚；run 创建时固定 `config_release_id`
- **MCP / Skill / Pi 插件**
  - MCP 服务注册、校验、工具快照、schema hash、启停、健康检查
  - `WPS_MCP_MODE=cli` 时校验接口会真实启动隔离的 `wps365-cli mcp serve` 并执行 `tools/list`（默认 `mock`）
  - Skill 上传、扫描、审核、启用/停用（审核通过前不可启用）
  - 受信 Pi 插件登记/启停（要求签名）
- **Pi Agent 运行时**
  - 使用 `@earendil-works/pi-agent-core` 的 `Agent`、`subscribe`、`beforeToolCall`、`finishTurn` 与 `AgentTool`
  - 本地演示模型使用 `@earendil-works/pi-ai` 的 `fauxProvider`，按用户消息生成确定的工具调用/回复；工具实现为模拟 WPS 数据（日历/云文档/邮件/智能文档/消息）
  - 写工具（创建日程、发消息）由 `beforeToolCall` 拦截并创建审批；审批通过后恢复 run，绑定参数哈希与审批记录
  - run lease / fencing、取消、失败重试、Outbox 事件、SSE 时间线
- **运营与治理**
  - 总览 KPI、服务健康矩阵、趋势图
  - 运行状态与负载：实时 SSE、历史指标（回调、Run、Worker、MCP、模型错误、出站失败）
  - 审批中心、会话/消息查看、DLQ 查看/重放（写操作 DLQ 重放被策略阻止）
  - 审计检索与 JSON 导出、模型路由与配额、角色/密钥/Kill Switch

## 本地模式与生产设计的对应关系

首期为了让平台**无需外部基础设施即可启动和验收**，后端使用以下本地适配：

| 设计生产组件 | 本地运行实现 | 说明 |
|---|---|---|
| PostgreSQL + migrations | SQLite（Node 内置 `node:sqlite`） | 数据表/事务结构与设计文档对应；`DATA_DIR` 可配置 |
| Kafka + Outbox Relay | SQLite `outbox_events` + 进程内 Outbox 分发 | 保留 `topic/key/event_type/payload/status/attempts/DLQ` 语义；生产替换为 Kafka + 独立 Relay |
| Redis | 进程内（当前 demo） | 限流/缓存/锁可按同一接口替换 |
| 对象存储 | `apps/server/data/uploads` 本地目录 | Skill 上传与导出当前落本地盘 |
| KMS / Secrets Manager | `secrets` 表仅存指纹 + 环境变量默认值 | 生产接入真实 KMS；不把密钥返回前端 |
| Model Gateway | 内置 Pi `fauxProvider` 确定性模型 | 路由/配额/统计结构已存在；生产接入真实模型供应商或 OpenAI-compatible 网关 |
| `wps365-cli` MCP 执行 | 内置模拟 WPS 工具 + `mock` 工具目录 | 校验接口已可选真实调用 CLI `tools/list`；真实 delegated token 注入与工具执行是后续联调项 |
| Console BFF / OIDC | 同源 Fastify 控制面 + 本地账号会话 | Cookie + CSRF；生产替换 OIDC Authorization Code + PKCE |

> 本地演示数据（日历、文档、邮件、页面）来自 `apps/server/src/catalog.ts` 的模拟实现，便于离线验收完整交互；在真实 WPS 环境联调时替换为 MCP Gateway 调用 `wps365-cli mcp serve` 的实现。

## 目录结构

```text
apps/
  server/
    src/
      index.ts              # Fastify 入口，静态资源/API/Webhooks
      db.ts                 # SQLite schema 与公开数据访问
      seed.ts               # 演示数据
      auth.ts               # 本地会话、CSRF、RBAC
      agent-runtime.ts      # Pi Agent 运行时、审批、Outbox、SSE
      release-service.ts    # Agent 版本、配置发布/灰度/回滚
      catalog.ts            # WPS 模拟工具目录与执行
      security.ts           # 密码、WPS 签名/解密、KSO-1
      mcp-cli.ts            # 真实 wps365-cli MCP tools/list 校验客户端
      events.ts             # Outbox Relay + SSE Hub
      routes/               # auth/config/agents/plugins/runs/ops/webhooks
    test/platform.test.ts   # 集成测试（真实启动服务）
  web/
    src/
      App.tsx               # 路由与权限守卫
      components/           # AppShell、UI 组件、ECharts 包装
      lib/                  # API 客户端、认证、格式化、类型
      pages/                # 管理台页面
packages/
  contracts/                # 角色、权限、工具/接口共享类型
docs/                       # 产品与前后端设计文档
wps365-cli                  # 官方预构建 CLI（真实 MCP 校验可调用）
```

## 环境变量

复制 `.env.example` 为 `.env`（或在启动时传入）：

```text
PORT=3001
HOST=0.0.0.0
DATA_DIR=./data
WPS_APP_ID=app_demo_wps
WPS_APP_SECRET=demo_app_secret
WPS_ENCRYPT_KEY=demo_encrypt_key
WPS_APP_KEY=demo_app_key
WPS_ALLOW_UNSIGNED=true          # 本地演示允许未签名回调；生产必须设置 false
WPS_MCP_MODE=mock                # mock | cli（cli 校验会真实调用 wps365-cli mcp serve tools/list）
WPS365_CLI_PATH=../../wps365-cli
DEMO_PASSWORD=Admin@123
```

## 验证命令

```bash
pnpm typecheck     # 所有包 TypeScript 严格检查
pnpm test          # 启动独立测试服务，验证登录/RBAC/CSRF、读工具、写审批恢复、发布回滚、WPS 签名事件、通知
pnpm build         # 后端 tsc + 前端 Vite 生产构建
```

测试使用独立端口 `3107` 与临时 `DATA_DIR`，不会修改本地演示数据。

## 主要 API

统一前缀 `/api/v1`，错误格式 `{ code, message, trace_id, details? }`，写请求需要 `X-CSRF-Token`（登录后由 `/auth/me` 返回），配置更新支持 `If-Match`。

- 认证：`POST /auth/login`、`GET /auth/me`、`POST /auth/logout`
- 部署：`GET /deployment`、`GET/PUT /app`、`GET/PUT /bot`、`POST /app/test-connection`、`GET /secrets`、`POST /secrets/:name`
- Agent：`GET /agents`、`GET /agents/:agentId`、`POST /agents/:agentId/versions`、`POST .../validate`、`POST .../test`
- 发布：`GET/POST /config-releases`、`GET /config-releases/:id`、`POST .../canary|activate|rollback`
- MCP/Skill/插件：`/mcp-servers*`、`/skills*`（含上传预签名/raw PUT）、`/plugins*`
- 会话/运行/审批：`/conversations*`、`/runs*`、`/runs/:id/stream`（SSE）、`/approvals*`
- 运营：`/runtime/overview|metrics|services|stream`、`/ops/switches`、`/dlq*`、`/audit-logs`、`/audit-exports*`
- 模型/配额/安全：`/model-routes*`、`/quotas`、`/admin-users*`、`/roles`

## 已知边界 / 下一轮联调重点

1. 真实 WPS 应用回调协议字段/响应体需用企业测试应用联调确认；当前入口实现按设计文档的签名/解密模型提供 mock 与 fixture 测试能力。
2. 真实 `wps365-cli mcp serve` 的 delegated token 注入、工具参数映射与错误处理需要结合企业凭据做端到端验证；本地默认使用模拟工具目录与模拟业务结果。
3. 本地使用 SQLite/进程内 Outbox/内存模型适配；生产需替换为 PostgreSQL、Kafka、Redis、对象存储与 KMS，设计文档已给出表结构、Topic 与部署边界。
4. 本地账号认证用于演示；生产应接入 OIDC/SSO、RBAC 组映射与安全加固。

## 许可与参考

- Pi Agent：<https://github.com/earendil-works/pi>
- WPS 365 开放平台文档见 `docs/enterprise-wps-agent-platform-design.md` 参考输入。
