# WPS 365 Agent Platform

基于 **Pi Agent Core** 的企业级 WPS 协作 Agent 服务平台（单部署实例，支持多 WPS 应用，每个应用对应唯一应用机器人，与 WPS 平台保持一致，不做多租户）。应用与应用机器人通过管理台维护并持久化到 PostgreSQL，密钥写入 OpenBao；事件按应用路由，每个应用可绑定默认 Agent 与独立发布版本。包含管理/运营/审计前端、Node 后端、WPS 回调入口、配置发布、审批、MCP/Skill 热插拔和运行可视化。

设计文档：

- 总体设计：`docs/enterprise-wps-agent-platform-design.md`
- 后端设计：`docs/enterprise-wps-agent-platform-backend-design.md`
- 前端设计：`docs/enterprise-wps-agent-platform-frontend-design.md`

## 快速开始（真实中间件）

要求：Node.js 24、pnpm 11、Docker + Docker Compose；准备真实模型网关（OpenAI 兼容接口）、WPS 应用凭据，以及 Python Skill Runner 镜像（默认 `python:3.12-slim`，可用 `SKILL_PYTHON_IMAGE` 覆盖）。Compose 会启动一个长驻的 `wps-agent-skill-runner` 服务作为 Python 执行工作池。

```bash
# 1. 启动中间件与 Python Skill Runner 工作池：PostgreSQL / Redpanda / Redis / RustFS / OpenBao / skill-runner
docker compose -f deploy/docker-compose.yml up -d
# 首次执行前确保默认镜像可用（或用 SKILL_PYTHON_IMAGE 指向已预装依赖的自定义镜像）
docker pull python:3.12-slim

# 2. 配置环境变量
cp .env.example .env
# 编辑 .env：DATABASE_URL/中间件地址、MODEL_*、WPS_*、WPS365_CLI_PATH

# 3. 安装依赖并启动
pnpm install
set -a; source .env; set +a
pnpm dev
```

- 后端 API：<http://localhost:3001>
- 前端开发服：<http://localhost:5173>（Vite 代理 `/api`、`/webhooks` 到 3001）
- 中间件端点：PostgreSQL `5432`、Kafka `9092`、Redis `6379`、RustFS `9000/9001`、OpenBao `8200`
- 首次启动会初始化 PostgreSQL schema 并写入基础账号/配置（不再写入演示 Skill/插件/MCP 假数据）；删除数据库或设 `DB_RESET_ON_START=true` 可重置。设 `SEED_DEMO_DATA=true` 才会额外写入演示会话/运行/指标。

也可以构建并由后端托管静态前端：

```bash
pnpm build
set -a; source .env; set +a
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

## 组件架构

| 设计组件 | 运行实现 | 说明 |
|---|---|---|
| PostgreSQL | PostgreSQL 16 | 核心控制面/状态机/审计事实源；异步 `pg` 连接池，`?` 占位符自动转 `$n` |
| Kafka + Outbox Relay | Redpanda（Kafka API）+ `kafkajs` | 事务 outbox 发布 Kafka；消费组按 `event_id + consumer_group` 去重；失败重试 3 次入 DLQ |
| Redis | Redis 7 | outbox relay 分布式锁、run 执行锁/续租、Webhook/配额限流、邮箱 ID 缓存 |
| 对象存储 | RustFS（S3 兼容） | Skill 上传/包存储、审计导出 JSON、入站原始报文归档 |
| KMS / Secrets Manager | OpenBao（Vault 兼容 KV v2） | WPS/模型密钥启动从 OpenBao 读取；轮换写回 OpenBao；数据库只存指纹 |
| Model Gateway | Pi `openai-completions` 适配 | 调用 `MODEL_BASE_URL` 的真实 OpenAI 兼容模型；支持 tool calling、fallback 配置字段 |
| WPS MCP 执行 | 真实 `wps365-cli mcp serve` | 持久 stdio JSON-RPC 会话；`tools/list` 校验、`tools/call` 真实执行；业务 `code != 0` 判失败 |
| Python Skill 执行 | `wps-agent-skill-runner` 常驻工作池 | 固定数量 worker 线程执行 Python 子进程，独立临时工作目录与进程级资源限制；默认 bridge 网络，支持内网访问 |
| WPS 出站 | `im_message_send`（app 身份） | 审批卡片/回复消息经 Outbox → Kafka → CLI 发送；失败重试并进入 DLQ |
| 管理台认证 | 同源 Fastify 会话 + CSRF | 本地账号用于演示；生产接入 OIDC Authorization Code + PKCE |

## 当前能力

- **WPS 入站**
  - `/webhooks/wps/challenge`：challenge 回显（兼容 GET/POST）
  - `/webhooks/wps/event`：通用入口，按 `body.app_id` 或签名匹配应用；challenge 回显、HMAC-SHA256 验签、AES-256-CBC 解密（key = MD5(App Secret) 十六进制）、原始报文入 RustFS、入站去重、Outbox → Kafka
  - `/webhooks/wps/apps/{app_id}/{event,callback,bot}`：多应用推荐入口，每个应用使用独立密钥验签/解密；一个应用唯一对应一个应用机器人
  - `/webhooks/wps/callback`：卡片回调 challenge、KSO-1 验签（`X-Kso-Authorization` / `X-Kso-Date`）/ 审批决策
  - `/webhooks/wps/bot`：机器人消息回调
  - `/webhooks/wps/health`：回调入口健康检查
  - 本地调试：`POST /api/v1/dev/simulate-message`（可指定 `app_ref` / `app_id`）
- **配置管理**
  - 多 WPS App 管理（1 应用 = 1 应用机器人）：应用及其唯一应用机器人通过平台维护，独立回调 URL、Scopes、默认 Agent 与启停状态；应用名称在启动、创建、密钥轮换和测试连接时从 `GET /v7/developer/applications/current` 自动同步；密钥引用与轮换只保存指纹，明文写 OpenBao
  - 对话文件/附件接收：WPS 文件消息解析 `message.content.file.cloud`、`message.content.file.local` 以及 `rich_text.elements[].elements[].doc_content.file`（在线文档 @ 引用）元数据并写入消息附件；本地文件通过 `GET /v7/chats/{chat_id}/messages/{message_id}/resources/{storage_key}/download` 下载到对象存储，并抽取 DOCX/XLSX/PPTX/文本内容交给 Agent（内容存对象存储）；解析云盘链接需要企业套餐权益 `interface_company_doc`（商业高级版/商业旗舰版），满足时自动解析文件、抽取 Markdown 文本并交给 Agent；权益不足时保留文件链接与明确失败原因；图片、PDF 等当前仅记录元数据或原文件，不自动抽取文本
  - Agent Studio：新增/删除 Agent（每个 Agent 自动生成初始版本 v1；被应用机器人绑定或已有发布/运行记录的 Agent 禁止删除）、草稿版本、校验、测试对话、系统提示词、模型路由、MCP 服务绑定、按业务域折叠的工具白名单、Skill 与 Pi 插件绑定、限额
  - 配置发布：`CANDIDATE → CANARY → ACTIVE → ARCHIVED`，支持按 `conversation_key` 灰度、激活、回滚；run 创建时固定 `config_release_id`
- **MCP / Skill / Pi 插件**
  - MCP 服务：启动时通过 `wps365-cli mcp tools --json` 加载 120 个精装工具 / 9 个业务域；按业务域拆分为 9 个独立服务：`wps365-calendar`（25）、`wps365-drive`（23）、`wps365-im`（15）、`wps365-mail`（8）、`wps365-user`（5）、`wps365-dbsheet`（14）、`wps365-meeting`（13）、`wps365-airpage`（9）、`wps365-airsheet`（8）；旧 `wps365-core` 绑定自动迁移；工具快照、风险分级（read/write/high-risk）、身份模式（app/delegated/双身份）、schema hash、启停与实时 CLI `tools/list` 校验
  - Skill 上传与扫描：支持 ZIP（需包含 `SKILL.md`，Python 脚本放在 `scripts/*.py`，可选 `manifest.json`/`requirements.txt`）或单个 `SKILL.md`；安全解压、路径穿越/符号链接/大小限制校验、校验和与入口脚本校验、审核、启用/停用
  - Skill 运行时：`SKILL.md` 指令注入系统提示词；Python Skill 通过 `skill_run` 调用常驻 `wps-agent-skill-runner` 工作池（默认 16 并发 worker，容器 CPU/内存限额，请求内独立临时 `/work`、进程级 CPU/内存/文件大小/超时限制、stdout/stderr 截断、产物列表）；默认使用 Docker bridge 网络可访问内网/外网，不再每次调用启动新容器
  - Skill 并发与扩展：Node 侧通过 `SKILL_RUNNER_MAX_CONCURRENCY` 限制并发请求，`SKILL_CACHE_DIR`（默认 `apps/server/data/skill-cache`）挂载给 Runner 只读使用；可增加 Runner 副本并在 `SKILL_RUNNER_URL` 中用逗号配置多个地址做轮询（副本需共享 Skill 缓存目录），或前置内网负载均衡
  - Skill 用户上下文：平台从 Run 记录自动注入 `SKILL_RUN_ID`、`SKILL_USER_ID`、`SKILL_APP_ID` 等环境变量，不信任模型传入的身份参数；默认不注入密钥
  - Skill 网络安全：Runner 位于 Docker bridge 网络，可访问内网服务（包括 `host.docker.internal` 映射到宿主机）；如需限制出口，请通过 Docker 网络策略、iptables 或前置代理做 allowlist，并建议设置 `SKILL_RUNNER_TOKEN` 保护 Runner HTTP 端口
  - 依赖边界：Python Runner 运行阶段不自动 `pip install`，`requirements.txt` 仅记录在 Skill manifest 中；依赖由管理员预先构建到自定义 `SKILL_PYTHON_IMAGE`（停用/下线该镜像或切换 `SKILL_PYTHON_IMAGE` 后重启 Runner）
  - 本地回退：未配置 `SKILL_RUNNER_URL` 时仍保留单次 `docker run` 执行模式（仅用于本地开发/调试，不适合高并发）
  - 受信 Pi 插件登记/启停（要求签名）
- **Pi Agent 运行时**
  - 使用 `@earendil-works/pi-agent-core` 的 `Agent`、`subscribe`、`beforeToolCall`、`finishTurn` 与 `AgentTool`
  - 模型通过真实 OpenAI 兼容网关执行，工具调用经 `wps365-cli mcp serve` 执行（日历/云文档/邮件/IM）
  - 写工具（创建日程、发消息）由 `beforeToolCall` 拦截并创建审批；审批通过后恢复 run，绑定参数哈希与审批记录
  - 用户交互：入站消息立即回复“已收到，正在处理”；Agent 可通过内置 `ask_user` 工具暂停 Run 为 `WAITING_INPUT`，等待用户在 WPS 回复后继续；长耗时 `skill_run` 发送执行进度提示
  - 会话上下文：每个新 Run 会加载本会话最近的历史消息（最近 24 条、最多 12,000 字，过滤即时确认/审批提示等瞬态消息），作为 user/assistant 消息传给模型；审批恢复与 `ask_user` 恢复沿用挂起时的完整消息状态
  - 附件意图确认：用户只发来文件、没有文字指令时暂不创建 Run，平台先回复“已收到文件：xxx，请问您希望我如何处理这个文件？”；用户下一轮回复意图后，平台自动合并待处理文件上下文并创建 Run；连续发送多个文件也会合并
  - 审批下放用户：审批消息以可读文本发送到 WPS 会话，发起人直接回复「批准」/「拒绝」即可恢复或取消；审批记录同时绑定 `requested_by` 与 `conversation.user_id`，非发起人不能冒充审批；`platform_admin` / `app_admin` / `ops` 保留管理员兜底权限
  - 死进程清理：运行时每 30 秒扫描并终结超时状态为 `TIMED_OUT`（默认等待输入 10 分钟、等待审批 30 分钟、排队 2 分钟、运行租约 45 秒），清理关联待审批、待处理输入、工具步骤和过期附件上下文；新消息遇到已超时的活动 Run 会先终结旧 Run 再创建新 Run；阈值可通过 `RUN_*` 环境变量调整
  - run lease/fencing、取消、失败重试、Kafka 事件、SSE 时间线
- **运营与治理**
  - 总览 KPI、服务健康矩阵（真实探测 PostgreSQL/Redis/Kafka/RustFS/OpenBao/模型/CLI）
  - 运行状态与负载：实时 SSE、历史指标
  - 审批中心、会话/消息查看、DLQ 查看/重放（写操作 DLQ 重放被策略阻止）
  - 审计检索与导出（JSON 存 RustFS，带过期下载）、模型路由与配额、角色/密钥/Kill Switch
  - 模型路由可新增/编辑/启停/删除（被 Release 引用的路由禁止停用/删除）；`limits.max_tokens`、`limits.timeout_ms`、`limits.max_concurrency` 会用于真实模型请求，其中并发限制通过 Redis 跨实例控制；限额修改立即对引用该路由的 Release 生效
  - 模型路由支持独立 API Key：填写后写入 OpenBao/Vault 的 `model_route_<route_id>_api_key`，数据库与页面只保存/展示指纹，不返回明文；留空回退全局 `model_api_key`；可在「密钥引用」中轮换、在编辑弹窗中清除

## 环境变量

完整模板见 `.env.example` / `.env.real.example`。要点：

```text
DATABASE_URL=postgres://wps:wps_dev_password@127.0.0.1:5432/wps_agent
KAFKA_BROKERS=127.0.0.1:9092
REDIS_URL=redis://127.0.0.1:6379
S3_ENDPOINT=http://127.0.0.1:9000
S3_BUCKET=wps-agent-platform
VAULT_ADDR=http://127.0.0.1:8200
VAULT_TOKEN=root
WPS_BOT_ID=bot_wps_assistant
PUBLIC_BASE_URL=https://your-public-domain
WPS_CALLBACK_URL=https://your-public-domain/webhooks/wps/event
WPS_APP_ID=your_wps_app_id
WPS_APP_SECRET=...             # 首次启动写入 OpenBao
WPS_ENCRYPT_KEY=...
WPS_APP_KEY=...
WPS_ALLOW_UNSIGNED=false
WPS_MCP_MODE=cli
WPS365_CLI_PATH=/opt/wps365-cli
WPS365_AUTH=app
SKILL_RUNNER_URL=http://127.0.0.1:8130
SKILL_PYTHON_IMAGE=python:3.12-slim
SKILL_RUNNER_TIMEOUT_MS=15000
SKILL_RUNNER_MAX_TIMEOUT_MS=60000
SKILL_RUNNER_MAX_WORKERS=16
SKILL_RUNNER_MAX_CONCURRENCY=32
SKILL_RUNNER_NETWORK=bridge
MODEL_BASE_URL=https://your-model-gateway/v1
MODEL_API_KEY=...
MODEL_NAME=...
SEED_DEMO_DATA=false
```

`.env` 不会自动加载；请 `set -a; source .env; set +a` 后启动。Linux 上需使用对应平台的 `wps365-cli` 构建（仓库根目录二进制为 macOS x86_64）。

## 验证命令

```bash
pnpm typecheck     # 所有包 TypeScript 严格检查
pnpm build         # 后端 tsc + 前端 Vite 生产构建
pnpm test          # 真实中间件集成测试（见下）
```

`pnpm test` 要求本机中间件已启动；测试会：
- 创建独立数据库 `wps_agent_test`（`TEST_DATABASE_URL` / `TEST_PG_ADMIN_URL` 可覆盖），启动时重置 schema
- 使用独立 Kafka 消费组 `wps-agent-platform-test-<pid>`（避免消费历史测试事件）
- 在测试进程内启动本地 WPS API / OpenAI 兼容模型 stub，通过 `WPS365_API_BASE`、`MODEL_BASE_URL` 驱动真实 `wps365-cli mcp serve` 与 Pi 模型适配器
- 使用独立 OpenBao 密钥路径 `wps-agent-platform-test` 与 S3 bucket `wps-agent-platform-test`

测试覆盖：认证/CSRF、真实模型 + CLI 只读工具、写审批暂停/恢复、发起人聊天审批与 `ask_user` 暂停/恢复、发布灰度/回滚、签名加密事件入站、RBAC、纯函数。

## 主要 API

统一前缀 `/api/v1`，错误格式 `{ code, message, trace_id, details? }`，写请求需要 `X-CSRF-Token`（登录后由 `/auth/me` 返回），配置更新支持 `If-Match`。

- 认证：`POST /auth/login`、`GET /auth/me`、`POST /auth/logout`
- 部署：`GET /deployment`、`GET/PUT /app`、`GET/PUT /bot`、`POST /app/test-connection`、`GET /secrets`、`POST /secrets/:name`
- Agent：`GET /agents`、`GET /agents/:agentId`、`POST /agents/:agentId/versions`、`POST .../validate`、`POST .../test`
- 发布：`GET/POST /config-releases`、`GET /config-releases/:id`、`POST .../canary|activate|rollback`
- MCP/Skill/插件：`/mcp-servers*`、`/skills*`（含上传/下载）、`/plugins*`
- 会话/运行/审批：`/conversations*`、`/runs*`、`/runs/:id/stream`（SSE）、`/approvals*`
- 运营：`/runtime/overview|metrics|services|stream`、`/ops/switches`、`/dlq*`、`/audit-logs`、`/audit-exports*`
- 模型/配额/安全：`/model-routes*`、`/quotas`、`/admin-users*`、`/roles`

## 已知边界 / 联调重点

1. 真实模型调用需要可用的 OpenAI 兼容网关与工具调用能力；未配置 `MODEL_BASE_URL` 时 run 会以 `MODEL_CONFIG_INVALID` 明确失败。
2. 真实 WPS 业务调用需要有效 `WPS365_ACCESS_TOKEN` 或可用的 `WPS365_CONFIG_DIR`（CLI 登录态）；无凭据时 `mcp tools/list` 正常、`tools/call` 返回 WPS 鉴权错误并进入 DLQ。
3. WPS 回调字段/响应体仍需用企业测试应用联调确认；当前入口按设计文档模型实现签名/解密与 fixture 测试能力。
4. OpenBao 以 `-dev` 模式部署用于本机；持久化需改用正式存储并配置 seal/unseal、TLS 与轮换流程。
5. WPS 开发者后台的“事件与回调”验证地址必须 WPS 开放平台服务器可访问；建议使用标准 443 端口的 HTTPS 域名并放通 WPS 出网 IP。`http://` 或非标准端口（如 33001）可能被平台拒绝或网络拦截。
6. 管理台仍使用本地账号会话；生产应接入 OIDC/SSO、RBAC 组映射与安全加固。
7. `deploy/docker-compose.yml` 使用镜像源变量 `REGISTRY`（默认 `docker.1ms.run`），其他环境可改为官方源或私有仓库。

## 许可与参考

- Pi Agent：<https://github.com/earendil-works/pi>
- WPS 365 开放平台文档见 `docs/enterprise-wps-agent-platform-design.md` 参考输入。
