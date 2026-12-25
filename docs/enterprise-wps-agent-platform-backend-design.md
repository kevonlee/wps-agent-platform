# 企业级 WPS 365 Agent 平台后端技术设计

| 项目 | 内容 |
|---|---|
| 文档版本 | v0.1（实现设计草案） |
| 状态 | 待评审 |
| 日期 | 2026-12-25 |
| 关联设计 | `docs/enterprise-wps-agent-platform-design.md` |
| 适用范围 | 单企业 / 单 WPS 协作应用 / 单 Bot / 单主 Agent 部署实例 |
| 推荐运行时 | Node.js 22 LTS + TypeScript strict |
| 核心框架 | NestJS + Fastify adapter |
| 数据与总线 | PostgreSQL 16+、Kafka、Redis、S3 兼容对象存储 |
| 管理协议 | REST + OpenAPI 3.1；服务间 mTLS + JSON API |
| Agent 运行时 | 基于 Pi Agent Core 的无头 Worker |

> 本文细化主设计中的后端实现边界，不改变“单部署实例、不做多租户、多 Agent 通过独立部署实例隔离”的前提。未在 PoC 中确认的 WPS 协议细节、CLI token 注入能力，以主设计第 20 节风险清单为输入，不在实现层假设。

---

## 1. 目标、边界与关键决策

### 1.1 目标

后端提供五个可独立扩展的能力面：

1. **接入面**：接收 WPS 事件/卡片/机器人回调，验签、解密、快速 ACK、可靠落库。
2. **控制面**：管理应用、Bot、主 Agent 版本、配置发布、MCP/Skill/插件注册与热切换。
3. **运行面**：消费任务，按 Pi Agent loop 执行模型/工具调用，支持审批、取消、超时、崩溃恢复。
4. **出站面**：统一向 WPS 发送消息、卡片、进度，控制限流、分段、重试与去重。
5. **治理面**：运营查询、DLQ、审计、配额、Token/密钥使用、运行指标和告警。

### 1.2 非目标

- 不做多租户、RLS、租户计费；
- 不做多 Agent 同实例路由；需要不同 Agent/Bot 时复制部署实例；
- 不把低层 `wps365-cli api` 作为通用工具暴露给模型；
- 不在数据库中保存明文 WPS secret、access token、refresh token、模型 key；
- 不让前端或模型直接调用 WPS API；出站统一经过 Outbound Worker；
- 不把 Kafka 当配置/会话事实源；PostgreSQL 是控制面和状态机事实源。

### 1.3 架构决策（ADR 摘要）

| 决策 | 选择 | 理由 |
|---|---|---|
| 语言与运行时 | TypeScript + Node.js 22 LTS | 与 Pi Agent/前端共享类型；统一工具链 |
| HTTP 框架 | NestJS + Fastify adapter | 模块化/DI/守卫成熟，Fastify 低开销；支持 raw body 做签名校验 |
| 数据访问 | Drizzle ORM + SQL migrations；复杂 SQL 手写 | 强类型、SQL 可控，支持分区/行锁/`SKIP LOCKED` |
| 事实源 | PostgreSQL 单部署独立库/schema | 事务可靠，配置/run/审批/审计统一 |
| 异步总线 | Kafka，事务 Outbox 产生关键事件 | 削峰、重放、解耦；避免双写丢事件 |
| 临时状态 | Redis 仅用于限流、短期锁、缓存 | 不承担业务事实 |
| 文件/长内容 | S3 兼容对象存储 + 预签名 URL | 原始回调、附件、长结果、Skill 包、导出 |
| 管理 API | REST/OpenAPI 3.1，JSON 用 `snake_case` | 与 CLI/MCP/主设计样例一致；前端生成客户端 |
| 服务间协议 | HTTP/JSON + mTLS；首期不引入 gRPC | 降低运维复杂度；MCP 侧继续使用 stdio JSON-RPC |
| 配置模型 | 不可变版本 + 统一 `config_release`；run 固定版本 | 热插拔不影响活跃 run，可灰度/回滚 |
| 工具授权 | Policy 签发短期 `authorization_token`，MCP Gateway 校验 | 模型/Worker 不能绕过白名单、审批与参数绑定 |
| 管理认证 | Console BFF 承担 OIDC Authorization Code + PKCE；服务端会话 | 浏览器不持有 WPS/模型凭据或长期 token |
| 部署形态 | 单代码仓库、模块化包、多部署入口 | 先模块化，按负载拆分；避免过早微服务化 |

### 1.4 首期定版默认值

以下默认值可在配置中覆盖，但代码需围绕它们设计：

- 入站请求体上限 1 MB；WPS 原始报文加密落库，异步归档到对象存储；
- 单会话同时最多 1 个活跃 run；新消息进入 `run_inputs`，按 `steer` / `follow_up` 策略处理；
- run lease 初始 45 秒，续租周期 15 秒，fencing token 单调递增；
- MCP 默认超时 30 秒，最大 120 秒；可读工具最多自动重试 1 次，写工具默认不自动重试；
- 管理 API 写操作要求 `Idempotency-Key`；配置更新要求 `If-Match`；
- 审计日志 append-only，业务库不提供更新/删除 API；
- Kafka 关键事件至少一次 + 消费端去重；不承诺“全局恰好一次”。

---

## 2. 服务拓扑与代码结构

### 2.1 后端服务拓扑

```mermaid
flowchart TB
    subgraph WPS["WPS 365"]
        WC["机器人消息 / 卡片 / 事件回调"]
        WA["WPS API"]
    end

    subgraph EDGE["接入与管理边缘"]
        ING["wps-ingress-gateway"]
        BFF["console-bff"]
    end

    subgraph CORE["控制面"]
        CP["control-plane-api"]
        PLUG["plugin-config-manager"]
        OPS["ops-audit-service"]
    end

    subgraph ASYNC["可靠异步层"]
        PG[("PostgreSQL<br/>inbox / outbox / 状态")]
        K[("Kafka")]
        REDIS[("Redis")]
    end

    subgraph RUNTIME["Agent 运行与能力"]
        W["agent-worker<br/>dispatcher / executor"]
        MG["mcp-gateway"]
        MP["wps365-cli mcp serve<br/>隔离进程/池"]
        LM["model-gateway"]
        OB["outbound-worker"]
        TB["token-broker<br/>可先作为模块"]
    end

    subgraph DATA["数据与治理"]
        OBJ[("Object Storage")]
        KMS["KMS / Secrets Manager"]
        OBS["OpenTelemetry / Prometheus / Logs"]
    end

    WC --> ING
    ING --> PG
    PG -->|"Outbox Relay"| K
    K --> W
    W --> CP
    W --> MG
    MG --> MP
    MP --> WA
    W --> LM
    W -->|"outbound command"| K
    K --> OB
    OB --> WA
    OB --> CP
    BFF --> CP
    BFF --> OPS
    BFF --> W
    BFF --> PLUG
    CP --> PG
    PLUG --> PG
    OPS --> PG
    W --> PG
    CP --> KMS
    TB --> KMS
    MG --> TB
    OB --> TB
    W --> OBJ
    OBJ --> W
    CP --> OBS
    W --> OBS
    MG --> OBS
    OB --> OBS
```

### 2.2 部署单元

| 部署单元 | 模块/职责 | 入口 | 扩展依据 |
|---|---|---|---|
| `console-bff` | OIDC 登录、会话、CSRF、前端聚合 API、SSE 代理、权限裁剪 | 公网/内网 HTTPS | 并发会话、SSE 连接数 |
| `wps-ingress-gateway` | challenge、事件/卡片/机器人回调、验签解密、入站落库、快速 ACK | 公网 HTTPS（仅 webhook 路径） | 回调 QPS、p99 |
| `inbox-outbox-relay` | inbox 归档/outbox 投递 Kafka、重试、指标 | 无入站 | outbox 积压 |
| `control-plane-api` | 应用/Bot、Agent 版本、配置发布、策略、配额、审批、Token Broker 模块 | 内网 HTTPS | API QPS |
| `plugin-config-manager` | MCP/Skill/Pi 插件注册、上传、校验、签名/扫描、版本与启用状态 | 内网 HTTPS | 管理操作数 |
| `agent-worker` | `dispatcher` 角色消费入站并创建 run/输入；`executor` 角色执行 Pi loop、工具调用、审批挂起/恢复 | 无公网入站 | Kafka lag、并发 run、Worker 池 |
| `mcp-gateway` | MCP 配置解析、进程/连接池、工具调用代理、策略校验、结果归一化、审计 | 内网 HTTPS | 工具 QPS、活跃 MCP 进程数 |
| `model-gateway` | 模型路由、供应商适配、fallback、限流、DLP、成本/token 统计 | 内网 HTTPS | token/s、并发请求 |
| `outbound-worker` | WPS 消息/卡片发送、频控、分段、重试/去重、发送结果 | 无入站 | 发送队列、WPS 配额 |
| `ops-audit-service` | 运行查询、DLQ、审计、导出、运行状态聚合、告警联动 | 内网 HTTPS | 查询/导出请求 |
| `archiver-cronjob` | 原始载荷归档、过期清理、对账、统计汇总 | 定时任务 | 数据量 |
| `migration` | 数据库迁移；独立 Job，不发版同时执行 | Job | — |

> 首期可将 `plugin-config-manager`、`ops-audit-service`、`token-broker` 作为控制面模块，但代码边界和数据库写权限必须分开；部署表已为未来拆分留好入口。

### 2.3 单仓库结构

```text
wps-agent-platform/
├── apps/
│   ├── console-bff/
│   ├── wps-ingress-gateway/
│   ├── control-plane-api/
│   ├── agent-worker/
│   ├── mcp-gateway/
│   ├── model-gateway/
│   ├── outbound-worker/
│   ├── ops-audit-service/
│   ├── inbox-outbox-relay/
│   └── plugin-config-manager/
├── packages/
│   ├── contracts/        # Zod schema、OpenAPI、Kafka event schema、DTO
│   ├── domain/           # 状态机、策略决策、纯函数；禁止 I/O
│   ├── db/               # Drizzle schema、迁移、repository、事务工具
│   ├── pi-runtime/       # Pi Agent 适配、hooks、session adapter
│   ├── mcp-client/       # MCP JSON-RPC 客户端/进程管理协议
│   ├── wps-sdk/          # WPS API adapter、签名/解密/卡片协议
│   ├── auth/             # OIDC、RBAC、权限模型、服务间认证
│   ├── observability/    # OTel、logger、metrics、redaction
│   ├── testing/          # fixtures、mock WPS/MCP/模型、testcontainers
│   └── config/           # 强类型环境配置与校验
├── migrations/
├── deploy/
│   ├── k8s/
│   ├── docker/
│   └── local/
├── docs/
└── package.json / pnpm-workspace.yaml / turbo.json
```

**依赖规则：**

- `packages/domain` 不 import DB、Kafka、HTTP、NestJS；
- `apps/*` 可以依赖 `packages/*`，禁止反向依赖；
- 每个业务表只有一个写入归属模块；跨模块写操作通过该模块的内部 API 或领域事件；
- HTTP API 的 DTO、OpenAPI、前端客户端全部生成自 `packages/contracts`，禁止手写重复类型；
- 所有服务从 `packages/config` 读取配置，禁止散落 `process.env`。

### 2.4 内部接口与身份

- 服务间使用 mTLS（Kubernetes 可接 SPIFFE/service mesh），并携带 `traceparent`、`x-request-id`；
- 服务账号按最小权限区分：`ingress` 只能写 inbound/outbox；`worker` 只能写 run/tool/approval/outbox 相关；`outbound` 只能读 outbound 命令并写结果；
- 内部 API 前缀统一 `/internal/v1/*`，不通过公网 Ingress 暴露；
- 调用方身份从客户端证书/服务网格身份读取，不信任请求体中的 `service` 字段；
- 所有内部调用记录结构化审计日志（succinct，不含敏感参数原值）。

---

## 3. 关键链路

### 3.1 WPS 入站到 run 创建

```mermaid
sequenceDiagram
    autonumber
    participant W as WPS
    participant G as wps-ingress-gateway
    participant P as PostgreSQL
    participant R as outbox-relay
    participant K as Kafka
    participant D as agent-worker(dispatcher)
    participant X as agent-worker(executor)

    W->>G: POST /webhooks/wps/{type}（签名/加密）
    G->>G: KSO-1/事件签名、时间窗口、AES 解密、请求大小校验
    G->>P: 事务：insert inbound_event + outbox_event
    P-->>G: commit
    G-->>W: 200 / challenge 原样响应
    R->>P: claim pending outbox（SKIP LOCKED）
    R->>K: publish wps.inbound.normalized
    K->>D: consume（key=app:conversation）
    D->>P: 事务：upsert conversation/message；无活跃 run 则创建 run + outbox agent.run.requested
    K->>X: consume agent.run.requested
    X->>P: 获取 run lease、加载固定 config_release
    X->>X: 运行 Pi Agent loop
```

**入站事务边界：**

- Gateway 不调用模型、不调用 WPS 业务 API、不解析业务语义，只做适配/验签/解密/规范化/落库；
- 只有 `inbound_events` 和 `outbox_events` 在同一事务提交后，才返回 200；
- 重复 `app_id + external_event_id` 唯一冲突直接返回 200（已处理），但不重复写 outbox；
- challenge 请求不进入业务队列，校验通过后原样回显，不走数据库事务；
- 卡片回调、事件和机器人回调在 Gateway 中统一归一化为内部事件，业务处理在异步消费者完成。

### 3.2 Run 执行、审批与恢复

```mermaid
sequenceDiagram
    autonumber
    participant X as agent-worker
    participant P as control-plane/Policy
    participant A as Approval/Outbound
    participant M as mcp-gateway
    participant L as model-gateway
    participant W as WPS

    X->>L: 模型请求（带 run/trace/config release）
    L-->>X: 模型响应（可能含 tool call）
    X->>X: 校验工具 schema；记录 step
    X->>P: 申请 tool authorization(run, step, tool, parameter_hash)
    alt 允许
        P-->>X: short-lived authorization_token
        X->>M: tools/call + authorization_token
        M->>M: 验签、校验 hash/allowlist/identity
        M-->>X: normalized result + business_code
        X->>X: 记录工具结果；继续 loop
    else 需要审批
        P->>A: 创建 approval + outbox 审批卡片
        P-->>X: WAITING_APPROVAL + approval_id
        X->>X: 持久化挂起点，释放 lease，结束本轮执行
        A->>W: 发送审批卡片
        W->>P: 用户卡片回调（异步）
        A->>X: 审批通过后恢复 run（重验参数哈希）
        X->>P: 带 approval_id 重新申请 authorization
        P-->>X: allow / deny（已审批且参数未变）
    else 拒绝
        P-->>X: deny(code)
        X->>X: 记录策略拒绝，结束/降级
    end
```

**状态机（`runs.status`）：**

```text
QUEUED
  └─▶ RUNNING
        ├─▶ WAITING_APPROVAL ──(approved + resume)──▶ QUEUED/RUNNING
        ├─▶ SUCCEEDED
        ├─▶ FAILED
        ├─▶ CANCELLED
        ├─▶ TIMED_OUT
        └─▶ WAITING_INPUT（可选：等待用户补充信息）
WAITING_APPROVAL ──(rejected / expired)──▶ FAILED / CANCELLED
```

- 只有 `QUEUED`、`RUNNING`、`WAITING_APPROVAL`、`WAITING_INPUT` 属于占用会话的活跃状态；同一会话最多一个活跃 run（数据库部分唯一索引兜底）；
- 审批、取消、超时都通过数据库状态 + outbox 控制事件双写保证可恢复；
- 审批后恢复必须重新校验 `approval.status`、`approval.parameter_hash`、`run.status` 与 `config_release_id`；任何不一致均以 `APPROVAL_STALE` 拒绝；
- 写工具执行中崩溃：不自动重放，标记 `tool_executions.status=UNKNOWN`，run 标记 `FAILED` 或等待人工处理，并发出告警。

### 3.3 配置发布与热切换

```mermaid
flowchart LR
    D["草稿编辑<br/>Agent/MCP/Skill/Bot"] --> V["Validate<br/>schema/schema diff/健康检查/依赖"]
    V -->|失败| E["展示具体错误<br/>不创建 release"]
    V -->|通过| R["创建不可变 config_release<br/>content_hash"]
    R --> C["Canary N%<br/>按 conversation_key 分桶"]
    C --> A["激活为 active release"]
    A --> N["新 run 固定 active/canary release"]
    A --> O["已运行 run 仍使用旧 release"]
    A -->|异常/手动| RB["回滚：切换 active 指针到上一 release"]
```

- `config_release` 只包含不可变引用/快照（Agent version、tool policy、MCP config 版本、Skill 包版本、插件版本、模型路由、Bot/App 非敏感配置哈希）；
- 发布/激活/回滚不修改正在执行的 run；`runs.config_release_id` 永不更新；
- Worker 只缓存不可变 release；active 指针缓存 TTL ≤ 2 秒并订阅 `platform.config.changed` 失效；
- canary 默认按 `hash(conversation_key) % 100` 固定分桶，避免同一对话在灰度期间反复切换；组共享上下文使用 `chat_id + thread_id` 作为分桶键；
- 兼容性校验包括：Agent 引用的 MCP 工具仍存在、Skill 依赖的工具已申请、模型路由可用、审批策略未削弱必审写工具、密钥引用可解析。

### 3.4 出站发送

- Agent Worker 不直接发 WPS 请求；完成/进度/审批卡片都写入 `outbox_events`，最终发布到 `wps.outbound.commands`；
- Outbound Worker 按 `command_id` 去重，按应用/Bot/会话频控，长文本分段后再调用 WPS；
- WPS 发送结果写 `outbound_messages` / `messages` 并发布 `wps.outbound.results`；
- 发送成功前遇到显式可重试错误（429/明确 5xx）可退避重试；请求可能已到达 WPS 但结果未知（超时/连接中断）标记 `UNKNOWN`，不盲重发，交由对账/运营处理；
- 审批卡片由 Outbound Worker 使用受控模板生成，卡片回调只接受白名单 `callback_name`。

---

## 4. 模块详细设计

### 4.1 `wps-ingress-gateway`

**路由：**

```text
POST /webhooks/wps/challenge          # WPS 地址校验（按实际配置路径调整）
POST /webhooks/wps/event              # 事件订阅
POST /webhooks/wps/callback           # 交互卡片回调 xz_card
POST /webhooks/wps/bot                # 应用机器人/机器人消息回调
POST /webhooks/wps/webhook-bot        # 可选适配器
GET  /webhooks/wps/health             # 仅进程/依赖健康检查，不暴露拓扑
```

**处理流水线：**

1. 请求体大小、Content-Type、来源/IP（如网络可控）检查；
2. 根据 webhook 类型选择适配器：challenge / event / card callback / bot callback / webhook bot；
3. 常量时间验签；KSO-1 使用 raw body 计算摘要，时间窗口建议 ±5 分钟（按 WPS 文档/测试确认）；
4. 事件订阅用 `HMAC-SHA256(app_id:topic:nonce:time:encrypted_data, app_key)` 验签；AES-CBC/PKCS7 解密；任何异常均不进入业务处理；
5. 校验 `app_id` 与当前部署配置一致；从 WPS 原始字段提取稳定 event/message/callback 标识，生成 `external_event_id`（无法取得时使用 `sha256(raw_body + nonce + source)`，并记录生成规则版本）；
6. 归一化内部事件（参考主设计 5.3）；原始报文加密后写入 `inbound_events.raw_payload_ciphertext`（小包快速路径），同时记录 `raw_payload_key_ref`；
7. 同一事务插入 `inbound_events` 和 `outbox_events`；唯一冲突视为重复回调，返回成功；
8. 提交后 ACK；challenge 直接返回 `{challenge}`，不落库；
9. 响应体必须遵循 WPS 各回调类型要求；无法确认响应语义时只返回最小确认，PoC 验证后再固化。

**失败与重试：**

| 场景 | 响应/动作 |
|---|---|
| 验签/解密/时间窗口失败 | 4xx，计数指标；不落业务队列 |
| 重复 event id | 200，不创建新 outbox |
| PostgreSQL 不可用 | 5xx，WPS 可能有限重试；触发高优告警 |
| 原始包超过大小限制 | 413，审计/告警 |
| 内部未知错误 | 5xx，记录 trace_id；禁止返回内部细节 |

**适配器接口：**

```ts
interface WpsWebhookAdapter {
  readonly source: "event" | "card_callback" | "bot_callback" | "webhook_bot";
  verifyAndNormalize(input: {
    headers: Record<string, string>;
    rawBody: Buffer;
    receivedAt: Date;
  }): Promise<{ challenge?: string; event?: NormalizedInboundEvent }>;
}
```

所有适配器只做协议层处理，不查用户业务数据、不调用模型、不调用 WPS 业务 API。

### 4.2 `inbox-outbox-relay` 与可靠消息

**Outbox Relay：**

- 轮询 `outbox_events`：`status IN ('PENDING','RETRY') AND next_attempt_at <= now()`，使用 `FOR UPDATE SKIP LOCKED` 小批量认领；
- 认领后设置 `SENDING`、`locked_by`、`locked_until`；发送 Kafka 成功后写 `SENT`；
- 发送失败写 `RETRY` 或超过上限写 `DEAD`，记录 `last_error`、`attempts`、指数退避；
- 生产者开启幂等；消息 key 使用业务键（如 `app:conversation`、`run_id`）；
- 发送成功但 DB 更新失败时允许重发，由消费端 `event_id` 去重；
- 维护 `outbox` 指标：pending 数、最老消息年龄、发送延迟、失败数。

**Inbox 归档：**

- 定时 Job 将 `inbound_events.raw_payload_ciphertext` 上传对象存储并写 `raw_ref`，成功后清空密文、记录 `archived_at`；
- 归档前保留时间/大小上限；归档失败保留密文并重试，不能丢原始证据；
- 超过保留期的原始载荷按保留策略删除，但审计摘要保留。

**消费去重：**

- 每个消费组消费事件前在业务事务内插入 `processed_events(consumer_group, event_id, processed_at)`；
- 唯一冲突直接跳过并提交 offset；
- offset 在业务事务提交后 commit；处理失败不提交，按退避重试，超过次数转 `platform.dlq`；
- 幂等表按保留期清理，清理窗口必须大于 Kafka 最长重放窗口。

### 4.3 `control-plane-api`

**模块：**

| 模块 | 职责 |
|---|---|
| `app-config` | WPS App、Bot、回调地址、scope 配置、密钥引用、连接测试、配置版本 |
| `agent-config` | Agent 定义、不可变 AgentVersion、Prompt、模型策略、工具策略、限额 |
| `release` | 配置校验、创建 release、canary/activate/rollback、发布事件 |
| `mcp-registry` | MCP server 配置版本、启停、工具 schema 快照、健康检查 |
| `skill-registry` | Skill 上传/登记/扫描/审核/启停 |
| `plugin-registry` | 受信 Pi 插件登记、签名校验、状态 |
| `policy` | 工具授权、风险分级、审批规则、配额检查、tool authorization token 签发 |
| `approval` | 审批记录、决策、过期处理、卡片动作处理 |
| `token-broker` | app/delegated 短期 token lease、OAuth 连接、密钥引用解析 |
| `quota` | 用户/会话/应用/Agent/平台配额读写与检查 |
| `admin-auth` | 管理用户、角色绑定、权限矩阵 |
| `audit` | 写审计事件（同步落库或 outbox） |
| `jobs` | 导出、批量扫描等异步任务元数据 |

**写操作约束：**

- 所有配置表更新使用乐观锁 `version`/`etag`，冲突返回 409；
- AgentVersion、MCP config、Skill 包、发布版本不可变；主设计中的 `mcp_profile_id` / `skill_profile_id` 在实现中拆为 `agent_version_*` 绑定表，并由 `config_releases` 固化快照；
- 状态变更 + 业务记录 + 审计事件 + outbox 在同一事务内完成（或明确标注非事务的审计补偿，但关键操作必须事务一致）；
- `GET` 不返回 secret 原值，只返回 `secret_ref`、状态、末四位指纹、更新时间；
- `publish` 不能在请求线程里执行长时间健康检查；异步校验结果写入 validation job，发布接口只接受已完成校验的版本。

**Policy 授权接口（内部）：**

```text
POST /internal/v1/tool-authorizations
{
  "request_id": "uuid",
  "run_id": "uuid",
  "step_id": "uuid",
  "tool_name": "mcp__wps365__calendar_list",
  "arguments_hash": "sha256...",
  "identity_type": "app",
  "user_id": null,
  "approval_id": null
}
```

返回：

```json
{
  "decision": "allow",
  "authorization_token": "<short-lived-jwt>",
  "expires_at": "2026-12-25T10:00:30Z"
}
```

或：

```json
{
  "decision": "require_approval",
  "approval_id": "uuid",
  "expires_at": "2026-12-25T10:10:00Z"
}
```

或：

```json
{
  "decision": "deny",
  "code": "TOOL_NOT_ALLOWED",
  "message": "tool is not in the active agent allowlist"
}
```

- `arguments_hash` / `parameter_hash` 统一使用 `sha256(RFC 8785 JCS canonical_json(arguments))`；Worker、Policy、MCP Gateway 必须使用同一规范化实现，避免字段顺序/数字格式导致误判；
- 校验顺序：

1. 服务身份/调用方上下文；
2. run 是否处于可执行状态、是否仍持有 lease；
3. run 固定的 `config_release_id` 是否有效；
4. 工具是否在 release 快照的 allowlist 中，是否存在对应 MCP 工具及 schema；
5. 身份类型是否允许（app/delegated、用户 token 是否可用）；
6. 风险分级与审批规则：只读自动放行，写操作按策略直接拒绝/要求审批；
7. 配额/预算；
8. 若 `approval_id` 存在：审批已批准、参数哈希一致、未过期、approval 绑定的 run/step/agent/release 一致。

**Authorization Token 建议 Claim：**

```json
{
  "iss": "control-plane",
  "aud": "mcp-gateway",
  "sub": "<run_id>",
  "jti": "<authorization_id>",
  "tool": "mcp__wps365__calendar_list",
  "args_hash": "sha256...",
  "identity_type": "app",
  "user_id": null,
  "release_id": "uuid",
  "exp": 1766666430
}
```

- TTL 建议 30～60 秒；MCP Gateway 验签并校验 `aud`、`exp`、`jti` 未被吊销（可选 Redis 短期缓存）；
- 不含原始 token、不含完整参数、不含用户敏感信息；
- 签名密钥由 KMS/密钥服务管理并轮换。

### 4.4 `plugin-config-manager`

**MCP 注册/校验：**

- 支持 `stdio` 和 `http`（如未来需要）；`stdio` 配置包含 command/args，但 `command` 只允许白名单二进制/镜像内路径；
- 环境变量只允许引用 `secret_ref`，禁止把明文写入 `mcp_configs`；
- 校验：命令可执行、工具列表可获取、name/version 唯一、schema 结构合法、所需 domains 存在、超时在范围内；
- 保存 `tools_snapshot` 与 `schema_hash`；每次重连/升级后重新获取并比较；工具列表变化必须生成 diff 并由管理员确认；
- 启用状态由 `config_release` 引用与紧急 `disable`（kill switch）共同决定：
  - 正常上线走 release；
  - 紧急禁用可立即把 `mcp_configs.status` 改为 `DISABLED` 并写 audit；所有新 run 不再使用，活跃 run 下次工具调用被拒绝并告警。

**Skill 包：**

- 上传流程：BFF/控制面返回预签名上传 URL → 浏览器/运营工具上传 ZIP/包 → 客户端调用 finalize，服务端校验大小/校验和/签名 → 解析 manifest（name、version、description、entry、dependencies、resource list）；
- 扫描：解压前检查压缩炸弹/路径穿越；限制文件数/解压大小；禁止可执行文件/脚本（除非平台明确支持且走隔离）；记录扫描结果；
- 审核：管理员审核通过后才能被 release 引用；
- 存储：对象存储按 `sha256` 寻址；数据库只存元数据与 manifest；内容不可变。

**Pi 插件：**

- 首期仅支持平台内置/签名插件注册，不开放任意上传；
- 上传/登记同样校验 checksum、签名、兼容的 Pi/运行时版本；
- 状态 `REGISTERED/APPROVED/DISABLED`；加载由 Worker 在启动/滚动更新时完成，不直接热替换进程内模块；
- 所有插件变更写审计，并在 release 页展示生效版本与活跃 run 固定版本。

### 4.5 `agent-worker`（dispatcher + executor）

**角色 A：dispatcher**

消费 `wps.inbound.normalized`：

1. 按适配器产生的事件类型判断：普通消息、卡片动作、事件回调；
2. 消息类：upsert `conversations`、写 `messages`（内容大对象进对象存储，PG 保存引用/摘要）；
3. 在事务中检查该会话是否存在活跃 run：
   - 无：创建 `runs`（`QUEUED`，固定 release）并写 outbox `agent.run.requested`；
   - 有：写入 `run_inputs`（`steer`/`follow_up`），写 outbox `agent.run.control` 通知当前 run；
4. 事件类（非对话）：路由到对应处理器/审计/忽略；不无头无尾地创建 run；
5. 幂等：`processed_events` + 入站 `event_id`；重复消费不重复创建 run。

**角色 B：executor**

消费 `agent.run.requested` / `agent.run.control`：

1. 获取/续租 run lease（fencing token）；获取会话锁/检查活跃 run 约束；
2. 加载 `runs.config_release_id` 对应的不可变配置快照，构造 Pi Agent：
   - System prompt、模型路由、工具策略、Skill 内容、MCP 配置、插件版本；
   - 只加载平台审核过的资源，禁止读取项目 `.pi` 配置；
3. 加载会话：对象存储中的 Pi JSONL/会话树 + PG 索引；从 canonical context 恢复，避免并发覆盖；
4. Pi loop 事件映射：
   - `agent_start` / `turn_start` → 更新 run 状态与 `run_events`；
   - `message` → 保存消息摘要/引用，必要时流式事件到 Kafka；
   - `tool_execution_start/end` → 写 `run_steps`、`tool_executions`、审计；
   - `agent_end` → 最终状态 `SUCCEEDED`（或错误状态）；
5. 工具调用前调用 Policy 获取 authorization token；若返回 `require_approval`：
   - 事务更新 run 为 `WAITING_APPROVAL`、记录 step 挂起信息、释放 lease；
   - 不调用 MCP；审批卡片由 Control Plane/Outbox 发送；
6. 工具调用：通过 MCP Gateway，传入 run/step/authorization；超时/取消信号传播；
7. 工具结果：解析业务 code，脱敏、裁剪；大结果写对象存储，返回摘要/引用；
8. 结束：写最终状态、发布 `agent.run.events`/outbox outbound 命令；释放 lease；清理临时目录；
9. 取消：消费 `agent.run.control`/检查 `cancel_requested_at`，通过 `AbortController` 取消模型/工具调用；写 `CANCELLED`；写工具执行中断按 `UNKNOWN` 处理。

**会话并发与输入策略：**

- 活跃 run 存在时，新消息写入 `run_inputs`，事件类型 `steer` 优先插入当前上下文，`follow_up` 等当前 run 结束再创建新 run；
- Steering 参数变化可能改变模型输出/工具调用策略，平台需重新检查预算和审批；
- 同一会话的 `conversation_id` 使用部分唯一索引保证最多一个活跃 run；Worker 不能用内存锁替代数据库约束；
- 群聊默认按 `chat_id + user_id` 隔离 `conversation_key`；只有显式开启共享任务时才使用共享键，并记录开启人/范围。

**崩溃恢复：**

- 所有状态写入带 `lease_owner` + `lease_epoch` 条件；旧 Worker 的写入被拒绝；
- lease 过期后由 dispatcher/executor 认领：
  - 最后一步是模型调用/只读工具 → 可重试，增加 `attempt`；
  - 最后一步写工具为 `EXECUTING` → 标记 `UNKNOWN`，不重试，run 进入 `FAILED` 或人工处理，并告警；
  - 审批等待中 → 不占 lease，等待审批事件；
- checkpoint：每轮模型结束/工具结果落库后推进 `runs.checkpoint_step`；避免重放已完成的安全步骤。

**资源与沙箱：**

- Worker 容器非 root、只读根文件系统、独立临时目录、内存/CPU 限制；
- 出站白名单：Model Gateway、MCP Gateway、Token Broker、内部审计/对象存储；禁止公网；
- 单 run 限额：最大轮次、最大工具调用数、最大模型 token、最大时长、最大返回字节；
- 任何工具结果、邮件/文档内容一律标记为不可信数据，不进入 system prompt。

### 4.6 `mcp-gateway`

**职责：**

- 根据 `config_release_id` 解析启用的 MCP 配置和 tool policy；
- 管理 `wps365-cli mcp serve` 进程池/连接池；
- 对每次工具调用验签授权 token、校验参数哈希、工具白名单、身份要求；
- 获取 Token Broker 的短期 token，以隔离 `WPS365_CONFIG_DIR` 启动/复用 MCP 进程；
- 处理 JSON-RPC stdio 的请求/响应、超时、取消、崩溃重启、错误归一化；
- 对结果做业务 code 检查、脱敏、大小裁剪、对象存储引用；
- 输出审计事件与指标。

**内部调用接口：**

```text
POST /internal/v1/mcp/tools/list
POST /internal/v1/mcp/tools/call
POST /internal/v1/mcp/health-check
POST /internal/v1/mcp/reload      # 仅内部管理/控制面调用
```

`tools/call` 请求结构：

```json
{
  "request_id": "uuid",
  "run_id": "uuid",
  "step_id": "uuid",
  "config_release_id": "uuid",
  "tool_name": "mcp__wps365__calendar_list",
  "arguments": {"start": "2026-12-25"},
  "identity_type": "app",
  "user_id": null,
  "authorization_token": "<jwt>",
  "timeout_ms": 30000
}
```

响应结构：

```json
{
  "ok": true,
  "is_error": false,
  "business_code": 0,
  "data": {"items": []},
  "raw_ref": "s3://platform/run/.../tool-result.json",
  "duration_ms": 128
}
```

**池化键：**

```text
app pool:        app_id + config_release_id + manifest_hash + identity=app
delegated pool:  app_id + config_release_id + manifest_hash + identity=delegated + user_id
```

- app 池有界，按工具 QPS/并发配置；进程空闲超时回收；
- delegated 池按用户创建短期进程，空闲 2～5 分钟回收；全局上限 + 排队；
- 池满或启动失败：返回可重试错误 `MCP_CAPACITY_EXHAUSTED`，不无限 fork；
- 进程环境必须隔离：独立 `WPS365_CONFIG_DIR`、临时目录，不使用宿主全局 Keychain；不得共享用户 token；
- `WPS365_ACCESS_TOKEN` 等注入方式必须通过 PoC 确认；若 CLI 不支持安全的 per-process token 注入，则使用 Token Broker/CLI token provider 或平台受控 WPS API 适配器，不降级为共享 token。

**MCP 结果归一化：**

- 解析 `content[0].text` 中的 JSON；解析失败保留文本摘要并标记 `MALFORMED_MCP_RESULT`；
- 业务 `code != 0` 视为工具失败，不向模型伪装成功；
- `isError`、JSON-RPC error、进程退出、超时、取消分别映射到统一错误码；
- 大结果写对象存储，模型只拿摘要/结构裁片；记录 `raw_ref`；
- 每次调用记录 `tool_executions` 状态与审计摘要（参数哈希、结果摘要、业务 code、耗时），不记录明文 token。

**热切换与 schema 校验：**

- 新 run 使用新 release；旧 run 的进程池键包含 `config_release_id`，自然隔离；
- MCP 进程重连或版本升级后重新拉取 `tools/list`，与 release 中 `tools_snapshot` 比较；新增/变更工具未在授权快照内 -> 拒绝并告警；
- 禁用/回滚通过控制面 release + `mcp_configs.status`；活跃 run 排空后按 TTL 销毁旧进程。

### 4.7 `model-gateway`

- 提供内部模型调用接口（可兼容 OpenAI Chat Completions/Responses 形态，具体以 Pi 的 provider 接口为准）；
- 按 `config_release` 的模型路由选择 Provider/模型；支持超时、有限重试、fallback、熔断；
- 所有供应商密钥从 KMS/Secrets Manager 注入，不进 DB/日志/前端；
- 输入/输出 DLP：按应用/模型策略脱敏/阻断敏感字段；记录模型、版本、token 用量、成本、延迟；
- 不把工具调用副作用放在 Model Gateway；模型只返回结构化 tool call，由 Worker 执行；
- 流式响应使用 SSE/内部流；中断时返回明确错误，不猜测模型输出；
- 配额/限流键：应用、用户、模型、供应商；超限返回 `MODEL_QUOTA_EXCEEDED`/`MODEL_RATE_LIMITED`。

### 4.8 `outbound-worker`

- 消费 `wps.outbound.commands`，`command_id` 作为幂等键；
- 支持命令类型：`message.send`、`card.send`、`card.update`、`card.recall`、`progress.update`；
- 渲染前再次检查内容长度、敏感字段、目标会话/用户权限；使用 Bot 配置的模板；
- Redis token bucket 按 `app_id + bot_id` 控制 QPS/每分钟上限；超限排队/延迟；
- 长文本按段落/标题切分，带顺序号；结果按消息 ID 记录；卡片更新绑定 `external_message_id`；
- WPS API 调用通过 `wps-sdk`（内部 adapter），错误分类：
  - 可重试：限流、明确可重试 5xx（退避）；
  - 不可重试：参数/权限/用户不可见/内容超长；
  - 未知：超时/连接中断，写 `UNKNOWN`，告警/对账，不盲目重发；
- 发送成功/失败写结果和 outbox/audit；结果事件 `wps.outbound.results` 供运营展示。

### 4.9 `ops-audit-service`

- 提供运行/会话/审批/DLQ/审计/指标查询 API（BFF 调用）；
- 查询走只读副本/分析库/对象存储；不直接扫描 Kafka；
- DLQ：列表、详情（脱敏）、按条件重放；重放为异步 Job 并需权限、原因、幂等；写操作相关事件重放默认禁止或强制审批；
- 审计：只读、按时间/actor/action/resource/trace 检索、导出异步 Job；导出文件一次性签名 URL；
- 告警联动：将回调失败、Kafka lag、MCP 健康、模型限流等指标暴露给监控系统；
- 维护运行状态聚合（服务健康、并发 run、队列、MCP 池、WPS/模型错误），实时部分走 SSE。

### 4.10 Token Broker 与 WPS 集成

- **App 身份**：`app_secret`/`encrypt_key` 存 KMS，DB 只存 `secret_ref`；内部签发短生命周期 app access token；
- **Delegated 身份**：用户 OAuth 授权后，refresh/access token 存 KMS；Token Broker 按 `app_id + user_id + scope` 签发 lease；刷新失败标记身份不可用；
- **OAuth 回调**：独立公开回调路径 `/oauth/wps/callback`，校验 `state`/来源/签名后绑定连接；不在前端暴露 token；
- **轮换**：密钥支持多版本并行验签/解密，轮换后旧版本在窗口内可用，窗口结束吊销；
- **审计**：token 获取/刷新/失败/吊销写审计摘要，只记录身份、scope、结果、token 指纹/引用，不记录明文；
- **MCP 注入**：只通过隔离进程/配置或受控 token provider，不使用宿主 keychain/共享配置目录。

---

## 5. 数据模型与事务设计

### 5.1 通用约定

- ID 使用 UUIDv7（按时间排序，便于索引/分页）；外部 WPS ID 使用 `text` 原样保存；
- 时间戳 `timestamptz`，统一 UTC；数据库/API 均返回 ISO8601；
- JSON 使用 `jsonb`，只存已校验/版本化结构；大文本/附件不进 `jsonb` 主表；
- 状态使用 `text` + `CHECK` 约束（或 PostgreSQL enum，但发布迁移更复杂，建议 `text` + `CHECK`）；
- 所有表包含 `created_at`/`updated_at`（append-only 表可仅 `created_at`）；
- 敏感字段不落库明文；必要字段使用 KMS 信封加密，保存 `key_ref`/`ciphertext`；
- 迁移向前兼容：先加列/双写/回填，再切换读，最后删旧列；迁移与代码发布分离。

### 5.2 表清单

#### 配置与注册

| 表 | 关键字段 | 约束/说明 |
|---|---|---|
| `wps_apps` | `id`, `app_id`, `name`, `secret_ref`, `encrypt_key_ref`, `callback_config`, `scope_config`, `status`, `updated_at` | `app_id` 唯一；单部署最多一行有效配置；不存明文密钥 |
| `wps_bots` | `id`, `wps_app_id`, `bot_id`, `name`, `visibility`, `default_agent_id`, `config`, `config_version`, `status` | `bot_id` 唯一；config 为非敏感 Bot 行为配置 |
| `agent_definitions` | `id`, `name`, `description`, `status`, `active_version_id` | 单部署通常一个主 Agent；保留多记录以支持维护但运行时只激活一个 |
| `agent_versions` | `id`, `agent_id`, `version`, `system_prompt`, `model_policy`, `tool_policy_id`, `limits`, `created_by`, `created_at`, `published_at` | `(agent_id, version)` 唯一；发布后不可修改 |
| `tool_policies` | `id`, `name`, `version`, `allowlist`, `denylist`, `risk_overrides`, `approval_rules`, `limits`, `created_at` | `(name, version)` 唯一；工具 allowlist 含 MCP 工具名与域 |
| `mcp_configs` | `id`, `name`, `version`, `transport`, `command`, `args`, `url`, `env_refs`, `domains`, `exposure`, `timeout_ms`, `healthcheck`, `schema_hash`, `tools_snapshot`, `status`, `created_at` | `(name, version)` 唯一；`env_refs` 只存 secret ref；不可变版本 |
| `skill_packages` | `id`, `name`, `version`, `manifest`, `checksum`, `source_ref`, `size_bytes`, `scan_status`, `review_status`, `status`, `reviewed_by`, `created_at` | `(name, version, checksum)` 唯一；内容不可变 |
| `pi_plugins` | `id`, `name`, `version`, `manifest`, `checksum`, `signature`, `source_ref`, `compatibility`, `status`, `reviewed_by`, `created_at` | 只允许签名/审核插件 |
| `agent_version_mcp_configs` | `agent_version_id`, `mcp_config_id` | 联合主键；绑定关系随 AgentVersion 不可变 |
| `agent_version_skills` | `agent_version_id`, `skill_package_id` | 联合主键 |
| `agent_version_plugins` | `agent_version_id`, `plugin_id` | 联合主键 |
| `model_providers` | `id`, `name`, `version`, `kind`, `base_url`, `secret_ref`, `config`, `status` | `(name, version)` 唯一；不存模型供应商 key 明文 |
| `model_routes` | `id`, `name`, `version`, `primary`, `fallbacks`, `limits`, `dlp_policy`, `status` | `(name, version)` 唯一；发布版本引用不可变路由；变更需新版本/新 release |
| `config_releases` | `id`, `release_no`, `agent_version_id`, `tool_policy_id`, `model_route_id`, `mcp_config_ids`, `skill_package_ids`, `plugin_ids`, `app_snapshot`, `bot_snapshot`, `content_hash`, `status`, `rollout_percent`, `notes`, `created_by`, `created_at`, `activated_at`, `rolled_back_at` | `release_no` 唯一；`content_hash` 唯一；快照只含不可变引用/非敏感配置 |
| `deployment_state` | `id`（单行）, `active_release_id`, `canary_release_id`, `canary_percent`, `updated_at` | 单行约束（`CHECK id=1`）；指针更新需审计/乐观锁 |

#### 会话、运行与审批

| 表 | 关键字段 | 约束/说明 |
|---|---|---|
| `user_identities` | `id`, `wps_user_id`, `display_name`, `email_masked`, `status`, `last_seen_at` | `wps_user_id` 唯一 |
| `oauth_connections` | `id`, `user_id`, `provider`, `scopes`, `token_ref`, `refresh_token_ref`, `status`, `expires_at`, `updated_at` | `(user_id, provider)` 唯一；token 只在 KMS |
| `conversations` | `id`, `app_id`, `bot_id`, `chat_id`, `chat_type`, `user_id`, `scope`, `conversation_key`, `title`, `created_at`, `updated_at` | `conversation_key` 唯一；群聊默认按 user 隔离，共享 thread 需显式 scope |
| `messages` | `id`, `app_id`, `conversation_id`, `direction`, `wps_message_id`, `sender_user_id`, `content_ref`, `summary`, `content_hash`, `created_at` | 按时间分区；大内容在对象存储；唯一 `(app_id, wps_message_id)` 可用外部 ID 约束 |
| `outbound_messages` | `id`, `command_id`, `app_id`, `bot_id`, `conversation_id`, `kind`, `payload_ref`, `status`, `external_message_id`, `attempts`, `last_error`, `created_at`, `sent_at` | `command_id` 唯一；`status: PENDING/SENDING/SENT/FAILED/UNKNOWN/RECALLED`；用于发送状态与对账 |
| `run_inputs` | `id`, `conversation_id`, `run_id`, `message_id`, `kind`, `status`, `created_at`, `consumed_at` | `kind: new / steer / follow_up`；处理中消息不丢 |
| `runs` | `id`, `conversation_id`, `agent_version_id`, `config_release_id`, `status`, `priority`, `trace_id`, `idempotency_key`, `lease_owner`, `lease_epoch`, `lease_expires_at`, `checkpoint_step`, `cancel_requested_at`, `error_code`, `started_at`, `finished_at`, `created_at`, `updated_at` | `idempotency_key` 唯一；活跃 run 会话部分唯一索引；lease 索引 |
| `run_steps` | `id`, `run_id`, `seq`, `type`, `status`, `tool_name`, `tool_call_id`, `identity_type`, `input_hash`, `input_ref`, `result_ref`, `error_code`, `started_at`, `finished_at` | `(run_id, seq)` 唯一；记录模型/工具轮次 |
| `run_events` | `id`, `run_id`, `seq`, `type`, `payload_ref`/`payload`, `created_at` | 按时间分区；高吞吐事件/时间线；大 payload 入对象存储 |
| `tool_executions` | `id`, `run_id`, `step_id`, `tool_call_id`, `tool_name`, `identity_type`, `identity_id`, `parameter_hash`, `approval_id`, `status`, `external_resource_id`, `attempt`, `started_at`, `finished_at` | `(run_id, tool_call_id)` 唯一；写工具状态机 `PENDING/EXECUTING/SUCCEEDED/FAILED/UNKNOWN` |
| `approvals` | `id`, `run_id`, `step_id`, `tool_execution_id`, `status`, `risk_level`, `approver_scope`, `parameter_hash`, `requested_by`, `expires_at`, `decided_by`, `decided_at`, `reason`, `created_at` | 待审批部分唯一 `(run_id, step_id)`；允许过期/拒绝后按新 step 重新审批 |

#### 可靠消息、审计与治理

| 表 | 关键字段 | 约束/说明 |
|---|---|---|
| `inbound_events` | `id`, `app_id`, `external_event_id`, `source`, `type`, `conversation_key`, `actor_user_id`, `normalized`, `raw_payload_ciphertext`, `raw_payload_key_ref`, `raw_ref`, `status`, `received_at`, `archived_at` | `(app_id, external_event_id)` 唯一；原始大包异步归档 |
| `outbox_events` | `id`, `event_id`, `topic`, `key`, `event_type`, `payload`, `headers`, `status`, `attempts`, `next_attempt_at`, `locked_by`, `locked_until`, `last_error`, `created_at`, `sent_at` | 索引 `(status, next_attempt_at)`；发送成功后定期归档/清理 |
| `processed_events` | `consumer_group`, `event_id`, `processed_at` | 联合主键；消费幂等；定期清理 |
| `idempotency_keys` | `scope`, `key`, `request_hash`, `status`, `response_status`, `response_body_ref`/`response_body`, `expires_at` | 联合主键；HTTP 写接口幂等 |
| `dlq_messages` | `id`, `topic`, `partition`, `offset`, `key`, `payload_ref`/`payload`, `error`, `status`, `attempts`, `created_at`, `replayed_by`, `replayed_at` | 重放需权限/审计 |
| `audit_logs` | `id`, `actor_type`, `actor_id`, `action`, `resource_type`, `resource_id`, `trace_id`, `ip`, `detail`, `created_at` | append-only，按月分区；数据库角色禁止 UPDATE/DELETE |
| `audit_exports` | `id`, `requester`, `filter`, `status`, `file_ref`, `expires_at`, `created_at` | 导出异步 Job，一次性下载 |
| `quotas` | `id`, `scope_type`, `scope_id`, `dimension`, `limit`, `window_seconds`, `updated_at` | 唯一 `(scope_type, scope_id, dimension, window_seconds)`；scope 可为 app/user/agent |
| `admin_users` | `id`, `oidc_subject`, `email`, `display_name`, `status`, `last_login_at` | `oidc_subject` 唯一 |
| `role_bindings` | `id`, `principal_type`, `principal_id`, `role`, `created_by`, `created_at` | 单部署全局角色；`principal_type: user / group` |
| `async_jobs` | `id`, `kind`, `status`, `params`, `progress`, `result_ref`, `error`, `created_by`, `created_at`, `started_at`, `finished_at` | 导出/扫描/重放等异步任务 |

### 5.3 关键索引与约束

```sql
-- 同一会话只允许一个活跃 run；会话锁的数据库兜底
CREATE UNIQUE INDEX uq_runs_active_conversation
ON runs (conversation_id)
WHERE status IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'WAITING_INPUT');

-- lease 回收扫描
CREATE INDEX idx_runs_lease
ON runs (status, lease_expires_at)
WHERE status IN ('RUNNING');

-- outbox 认领
CREATE INDEX idx_outbox_pending
ON outbox_events (status, next_attempt_at, id);

-- 待审批队列；同一 run/step 不允许重复 pending 审批
CREATE UNIQUE INDEX uq_approvals_pending_run_step
ON approvals (run_id, step_id)
WHERE status = 'PENDING';
CREATE INDEX idx_approvals_pending
ON approvals (created_at)
WHERE status = 'PENDING';

-- 入站去重
CREATE UNIQUE INDEX uq_inbound_external
ON inbound_events (app_id, external_event_id);

-- 运行 timeline 查询
CREATE INDEX idx_run_events_run_seq
ON run_events (run_id, seq);

-- 审计检索
CREATE INDEX idx_audit_created ON audit_logs (created_at DESC);
CREATE INDEX idx_audit_resource ON audit_logs (resource_type, resource_id, created_at DESC);
```

### 5.4 事务与一致性规则

1. **入站事务**：`inbound_events` + `outbox_events` 同事务；冲突唯一键视为重复。
2. **Run 创建事务**：`messages` + `runs`（或 `run_inputs`）+ `outbox_events` 同事务；活跃 run 唯一索引冲突时回退为 pending input。
3. **工具执行**：
   - 调 MCP 前先写 `tool_executions`（`PENDING`）和 `run_steps`；拿 authorization 后写 `EXECUTING`；
   - `parameter_hash` 固定写入 `tool_executions` / `approvals`，执行前由 MCP Gateway 按同一 canonical JSON 重新计算；
   - MCP 返回/超时后写结果/`FAILED`/`UNKNOWN`；`UNKNOWN` 不自动重试写操作；
   - 写操作结果和外部资源 ID 必须与审计一致。
4. **审批决策**：审批状态 + outbox 恢复事件 + 审计同事务；使用 `SELECT ... FOR UPDATE` 防重复决策；已过期/已决策审批由条件更新拒绝并返回明确错误码。
5. **配置发布**：生成 release + 指针更新 + outbox `config.changed` + 审计同事务；非活跃 run 的配置不修改。
6. **Outbox 投递**：发送与状态更新非同一事务，允许重复；消费端以 `processed_events` 去重。
7. **幂等**：HTTP 写接口先校验 `Idempotency-Key` 的 `scope + key`；相同请求哈希返回缓存结果，不同请求哈希返回 409。
8. **并发写**：配置表使用 `version`/`etag` 乐观锁；审批使用状态转移条件更新（`UPDATE ... WHERE status='PENDING'`）防竞态。

### 5.5 Kafka Topic 与事件约定

| Topic | 生产者 | 消费者 | Key | 用途 |
|---|---|---|---|---|
| `wps.inbound.normalized` | Inbox/Outbox Relay | `agent-worker` dispatcher、审计 | `app:conversation` | 归一化消息/卡片/事件 |
| `agent.run.requested` | dispatcher/control-plane outbox | `agent-worker` executor | `app:conversation` | 创建/恢复/安全重试 run |
| `agent.run.control` | control-plane/worker outbox | executor 消费组（检查 lease/DB）、审计 | `run_id` | 取消、steering/follow-up、审批恢复信号（轻量通知；状态与 lease 校验以 DB 为准） |
| `agent.run.events` | `agent-worker` | Outbound Worker、Ops、审计 | `run_id` | 运行状态/时间线增量；高频事件可按采样/批量写，关键状态落 PG |
| `wps.outbound.commands` | Worker/控制面 outbox | Outbound Worker | `app:conversation` | 消息/卡片/进度发送命令 |
| `wps.outbound.results` | Outbound Worker | Ops、审计、消息对账 | `command_id` | 发送结果、限流错误、UNKNOWN |
| `platform.config.changed` | Control Plane outbox | Worker、MCP Gateway、BFF 缓存 | `release_id` | release 激活/回滚/紧急停用，用于缓存失效与通知 |
| `platform.audit` | 各服务 outbox/异步审计 | 审计归档、检索索引 | `entity_id` | 高吞吐审计明细归档（数据库仍保留关键审计） |
| `platform.dlq` | 各消费者 | Ops/人工重放 | `event_id` | 超过重试上限的失败消息 |

**事件信封（所有业务 Topic 共用）：**

```json
{
  "schema_version": "1.0",
  "event_id": "uuid",
  "event_type": "agent.run.requested",
  "app_id": "app_xxx",
  "occurred_at": "2026-12-25T10:00:00Z",
  "produced_at": "2026-12-25T10:00:00.250Z",
  "trace_id": "trace_xxx",
  "idempotency_key": "app_id:msg_id",
  "producer": "agent-worker.dispatcher",
  "payload": {}
}
```

**消费约定：**

- 消费组按职责/池拆分，例如 `worker-dispatcher`、`worker-executor`、`outbound`、`ops-indexer`；不要多个职责共用一个消费组导致消息被错误分走；
- 消费前在业务事务内写 `processed_events(consumer_group, event_id)`，唯一冲突跳过；
- 手动提交 offset，业务提交后 commit；失败退避重试，超过阈值写 DLQ 并告警；
- 事件 payload 大对象放对象存储，Kafka 只带引用；`event_id` 用于跨系统追踪，不能替代业务幂等键；
- `platform.config.changed` 只是失效通知，消费者仍以 PostgreSQL 的 active release 为准，避免丢失事件导致配置陈旧。

---

## 6. API 设计

### 6.1 通用规范

- 前缀：管理面 `/api/v1`（由 `console-bff` 暴露）；内部服务 `/internal/v1`；WPS 回调 `/webhooks/wps/*`；
- 内容类型：`application/json; charset=utf-8`；错误也可使用同一 JSON 结构；
- JSON 字段使用 `snake_case`；时间使用 UTC ISO8601；
- 成功响应不强制包 `{data:...}`：单资源直接返回对象，列表返回 `{ "items": [...], "next_cursor": "..." }`；
- 错误响应统一：

```json
{
  "code": "CONFIG_VERSION_CONFLICT",
  "message": "configuration was modified by another request",
  "trace_id": "trace_xxx",
  "details": {
    "current_etag": "\"v12\""
  }
}
```

- 分页：`limit`（默认 20，最大 100）+ `cursor`；游标基于 `(created_at, id)`，禁止深分页；
- 写操作：POST/PUT/PATCH/DELETE 支持 `Idempotency-Key`；配置类 `PUT`/`PATCH` 要求 `If-Match`；
- 审计：所有变更接口写入 `audit_logs`；响应带 `trace_id`；
- 权限：后端强制 RBAC + 资源/动作权限；BFF 仅做聚合，不放松权限；
- 速率限制：BFF 按用户/IP、内部按调用方限流；超限返回 429 + `Retry-After`。

### 6.2 管理面 API（BFF 对外）

#### 认证与当前主体

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/auth/login` | 重定向到 OIDC Authorization Code + PKCE |
| `GET /api/v1/auth/callback` | 处理 OIDC 回调，建立服务端会话，设置 HttpOnly Cookie |
| `POST /api/v1/auth/logout` | 注销会话，清理 Cookie |
| `GET /api/v1/auth/me` | 返回当前用户、角色、权限列表、`csrf_token` |

#### 应用、Bot 与部署

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/deployment` | 单部署信息、当前 active/canary release、回调状态摘要 |
| `GET /api/v1/app` | 当前 WPS App 配置（密钥只返回引用/指纹） |
| `PUT /api/v1/app` | 更新 App 非敏感配置/密钥引用；`If-Match` |
| `POST /api/v1/app/test-connection` | 后台测试 WPS 凭据/scope/回调配置（不返回密钥） |
| `GET /api/v1/bot` | Bot 配置 |
| `PUT /api/v1/bot` | 更新 Bot 配置；`If-Match` |
| `POST /api/v1/secrets/{ref}` | 仅写接口：提交 secret 值到 KMS，返回元数据/指纹，不返回原值 |

#### Agent 与配置发布

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/agents` | Agent 列表（单部署通常一个主 Agent） |
| `GET /api/v1/agents/{agent_id}` | Agent + 当前版本摘要 |
| `GET /api/v1/agents/{agent_id}/versions` | 版本历史 |
| `POST /api/v1/agents/{agent_id}/versions` | 创建草稿版本；不可修已发布版本 |
| `GET /api/v1/agents/{agent_id}/versions/{version}` | 版本详情/配置 |
| `POST /api/v1/agents/{agent_id}/versions/{version}/validate` | 异步校验 schema、工具、Skill、模型路由 |
| `POST /api/v1/agents/{agent_id}/versions/{version}/test` | 受控测试对话；默认 mock/只读，写工具需显式开启并审批 |
| `GET /api/v1/config-releases` | 发布历史/状态 |
| `POST /api/v1/config-releases` | 基于指定 AgentVersion/注册资源创建不可变候选 release |
| `GET /api/v1/config-releases/{release_id}` | release 快照、diff、影响面 |
| `POST /api/v1/config-releases/{release_id}/canary` | 设置灰度比例（`percent`），返回影响摘要 |
| `POST /api/v1/config-releases/{release_id}/activate` | 全量激活；服务端校验高权限与二次确认 |
| `POST /api/v1/config-releases/{release_id}/rollback` | 回滚/恢复到指定 release；审计 |
| `POST /api/v1/agents/{agent_id}/versions/{version}/rollback` | 兼容旧入口，映射到创建/激活回滚 release；优先用 release 接口 |

#### MCP、Skill、Pi 插件

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/mcp-servers` | MCP server 配置版本列表/状态 |
| `POST /api/v1/mcp-servers` | 注册新 MCP 配置版本 |
| `GET /api/v1/mcp-servers/{id}` | 配置详情、健康、工具快照 |
| `PUT /api/v1/mcp-servers/{id}` | 创建新版本/更新草稿，不直接改已引用版本 |
| `GET /api/v1/mcp-servers/{id}/tools` | 最新/指定版本工具 schema |
| `POST /api/v1/mcp-servers/{id}/validate` | 连通性、工具列表、schema/hash 校验 |
| `POST /api/v1/mcp-servers/{id}/disable` | 紧急停用（kill switch），活跃 run 新调用将被拒绝；需二次确认 |
| `POST /api/v1/mcp-servers/{id}/reload` | 仅管理/调试用途；重连/刷新工具快照 |
| `GET /api/v1/skills` | Skill 包列表 |
| `POST /api/v1/skills/uploads` | 申请 Skill 包预签名上传 URL |
| `POST /api/v1/skills` | 上传 finalize/登记 manifest/checksum |
| `GET /api/v1/skills/{id}` | 详情/扫描/审核状态 |
| `POST /api/v1/skills/{id}/scan` | 扫描包内容 |
| `POST /api/v1/skills/{id}/approve` | 审核通过；高权限+审计 |
| `POST /api/v1/skills/{id}/disable` | 停用 |
| `GET /api/v1/plugins` | Pi 插件列表（首期仅内置/签名） |
| `POST /api/v1/plugins` / `POST /api/v1/plugins/{id}/disable` | 登记/停用受信插件 |

#### 会话、运行与审批

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/conversations` | 按用户/会话/时间过滤 |
| `GET /api/v1/conversations/{id}` | 会话元数据与消息摘要 |
| `GET /api/v1/conversations/{id}/messages` | 分页消息（内容脱敏/权限裁剪） |
| `GET /api/v1/runs` | 按状态/用户/Agent 版本/时间过滤 |
| `GET /api/v1/runs/{run_id}` | run 状态、固定 release、错误、耗时 |
| `GET /api/v1/runs/{run_id}/timeline` | `run_events`/`run_steps` 聚合时间线 |
| `GET /api/v1/runs/{run_id}/stream` | SSE 实时运行事件；支持 `Last-Event-ID` |
| `POST /api/v1/runs/{run_id}/cancel` | 请求取消；写 `cancel_requested_at` + outbox 控制事件；`Idempotency-Key` |
| `POST /api/v1/runs/{run_id}/retry` | 仅安全场景：新 run/人工确认；写副作用未知或已执行时拒绝 |
| `GET /api/v1/approvals` | 待审批/历史列表 |
| `GET /api/v1/approvals/{approval_id}` | 审批详情、参数摘要、风险、关联 run |
| `POST /api/v1/approvals/{approval_id}/decision` | `{decision: approve/reject, reason, parameter_hash}`；`Idempotency-Key`；服务端校验权限/状态/哈希 |

#### 运维、审计、模型与安全

| 方法与路径 | 说明 |
|---|---|
| `GET /api/v1/runtime/overview` | 业务/服务健康摘要、当前 release、活跃告警 |
| `GET /api/v1/runtime/metrics` | 时间序列指标查询（metric、from、to、step、filters） |
| `GET /api/v1/runtime/services` | 各服务/依赖健康与负载快照 |
| `GET /api/v1/runtime/stream` | SSE 实时指标/状态增量 |
| `POST /api/v1/ops/switches` | 部署级 kill switch（停写工具/插件/后台任务等）；审计 |
| `GET /api/v1/dlq` | DLQ 列表/过滤 |
| `GET /api/v1/dlq/{id}` | 脱敏详情、重放影响 |
| `POST /api/v1/dlq/{id}/replay` | 异步重放；高权限 + reason + `Idempotency-Key` |
| `GET /api/v1/audit-logs` | 审计检索/分页 |
| `POST /api/v1/audit-exports` | 创建异步导出 Job |
| `GET /api/v1/audit-exports/{id}` | 导出状态/一次性下载 URL |
| `GET/PUT /api/v1/model-routes` | 模型路由/fallback/限流配置（版本化） |
| `POST /api/v1/model-routes/{id}/test` | 测试路由（不返回密钥） |
| `GET/PUT /api/v1/quotas` | 应用/用户/Agent 配额 |
| `GET /api/v1/admin-users` | OIDC 管理用户 |
| `GET /api/v1/roles` / `POST /api/v1/role-bindings` | 角色与绑定；写操作审计 |

### 6.3 关键请求/响应样例

**创建配置发布：**

```http
POST /api/v1/config-releases
Idempotency-Key: 6d5d8d1b-...
Content-Type: application/json

{
  "agent_version_id": "uuid",
  "bot_config": {
    "reply_style": "concise",
    "card_template_id": "default"
  },
  "notes": "enable calendar tools and new skill"
}
```

```json
{
  "id": "uuid",
  "release_no": 42,
  "status": "CANDIDATE",
  "content_hash": "sha256:...",
  "agent_version_id": "uuid",
  "mcp_config_ids": ["uuid"],
  "skill_package_ids": ["uuid"],
  "created_at": "2026-12-25T10:00:00Z"
}
```

**审批决策：**

```http
POST /api/v1/approvals/{approval_id}/decision
Idempotency-Key: uuid
Content-Type: application/json

{
  "decision": "approve",
  "reason": "verified target calendar",
  "parameter_hash": "sha256:..."
}
```

**运行时间线：**

```json
{
  "run": {
    "id": "uuid",
    "status": "WAITING_APPROVAL",
    "config_release_id": "uuid",
    "trace_id": "trace_xxx"
  },
  "items": [
    {
      "seq": 1,
      "type": "message",
      "status": "SUCCEEDED",
      "created_at": "2026-12-25T10:00:01Z"
    },
    {
      "seq": 2,
      "type": "tool_call",
      "tool_name": "mcp__wps365__calendar_event_create",
      "status": "WAITING_APPROVAL",
      "approval_id": "uuid"
    }
  ],
  "next_cursor": null
}
```

### 6.4 内部 API 摘要

| 调用方 → 被调方 | 接口 | 关键要求 |
|---|---|---|
| Worker → Control Plane | `POST /internal/v1/tool-authorizations` | mTLS；请求幂等；签发短期授权或创建审批 |
| Worker → MCP Gateway | `POST /internal/v1/mcp/tools/call` | authorization JWT 验证；参数哈希/allowlist/identity |
| Control Plane/UI → MCP Gateway | `tools/list`、`health-check` | 管理面调用，仅服务身份 |
| Worker → Model Gateway | `POST /internal/v1/llm/...` | 模型路由、流式、DLP、配额 |
| MCP Gateway/Outbound → Token Broker | `/internal/v1/tokens/lease` | 短期 lease；审计；不返回 refresh token |
| Worker/Outbound/Ingress → Outbox | 写 `outbox_events` | 事务内写入；Relay 统一投递 |
| BFF → Control/Ops | `/internal/v1/...` | BFF 服务身份；按用户权限传递主体上下文 |

### 6.5 权限矩阵（首期）

| 权限 | 平台管理员 | 应用管理员 | Agent 开发者 | 运营 | 审计员 |
|---|---|---|---|---|---|
| 查看应用/Bot/Agent | 是 | 是 | 是 | 是 | 是 |
| 编辑 Agent 草稿 | 是 | 是 | 是 | 否 | 否 |
| 发布/回滚 release | 是 | 是 | 否（可提交评审） | 否 | 否 |
| 管理密钥引用/轮换 | 是 | 否 | 否 | 否 | 否 |
| 管理 MCP/Skill/插件 | 是 | 是（审批需高权限） | 否（可提交） | 否 | 否 |
| 查看运行/会话 | 是 | 是 | 是（脱敏） | 是 | 是 |
| 取消 run | 是 | 是 | 是 | 是 | 否 |
| 审批决策 | 是 | 是 | 否 | 是（按授权） | 否 |
| DLQ 查看/重放 | 是 | 是 | 否 | 是（重放需单独权限） | 否 |
| 审计查看/导出 | 是 | 是 | 否 | 是 | 是 |
| 管理角色/权限 | 是 | 否 | 否 | 否 | 否 |

> 上述是默认权限模型；后端以权限字符串校验，角色可配置但内置角色不可删除。审批人资格由审批规则 + 角色/用户范围决定，不能由 Agent 自己设置。

---

## 7. 非功能与可靠性设计

### 7.1 超时、重试与幂等

| 调用/场景 | 超时 | 重试 | 幂等/去重 |
|---|---|---|---|
| WPS 入站处理 | 内部目标 < 1s，硬上限 < 3s | 不内部重试（WPS 可能重试） | `inbound_events` 唯一键 |
| Outbox → Kafka | 生产超时 10s | 指数退避，上限后 DEAD | `event_id` 消费去重 |
| Agent run 总时长 | 可配置，默认 10 分钟 | 不做整 run 盲重试 | lease/fencing + checkpoint |
| 模型请求 | 30～60s（按模型） | 对 429/5xx/超时有限重试；不含工具副作用 | request_id 记录，不重放已执行工具 |
| MCP 读工具 | 30s，最大 120s | 最多 1 次 | authorization 令牌 + 调用记录；MCP Gateway 重新计算参数哈希 |
| MCP 写工具 | 同上 | 默认 0 次 | `tool_executions` + approval + 外部资源 ID；超时/断连标记 UNKNOWN |
| WPS 消息发送 | 10s | 可重试错误退避；未知结果不盲重发 | command_id 唯一；`outbound_messages` 状态机 + 对账 |
| 审批决策 | 3s | 客户端可重试 | `Idempotency-Key` + 状态条件更新 |
| DLQ 重放 | 异步 | 按消息类型 | 人工权限 + 审计 + 幂等键 |

### 7.2 背压与隔离

- Kafka 消费按 Topic 独立 consumer group；Worker 拉取数量 + 并发上限，避免一次拉取过多导致内存/数据库连接耗尽；
- 按 `run_id`/会话键分区，单会话有序；后台任务使用独立 topic/worker pool，不阻塞交互；
- MCP Gateway 有进程池上限与工具队列；满载快速失败/排队，不无限 fork；
- 数据库连接池按服务隔离；审计/导出大查询走只读副本，限制超时；
- 模型/出站调用使用独立连接池和熔断，不让慢依赖拖垮整个 Worker。

### 7.3 高可用与灾备

- 所有业务服务无状态（除本地缓存），可多副本；Worker 通过 lease 协调，不依赖本地磁盘；
- PostgreSQL 主从/多可用区、PITR、定期恢复演练；Outbox/Inbox 与业务表同库事务；
- Kafka 至少 3 broker、副本/`min.insync.replicas`、Topic 位点监控；
- Redis Sentinel/Cluster；即使 Redis 丢失，限流/缓存可恢复，业务事实不丢；
- 对象存储版本化/生命周期；Skill 包按 checksum 可重新拉取；
- KMS/Secrets Manager 备份与轮换流程；密钥泄露时可快速吊销；
- 部署多实例 Agent/Bot 时，每实例独立数据库 schema、Kafka group/topic 前缀、配置目录和 Secrets。

### 7.4 安全控制落地

- **入站**：raw body 验签、常量时间比较、时间窗口、nonce 去重、AES-CBC、请求大小限制、应用配置匹配；
- **内部**：mTLS、服务账号授权、内部 API 不接受公网路由、authorization token 短期绑定参数哈希；
- **模型**：外部内容标记为不可信；工具执行由 Policy 硬校验；模型不直接构造 WPS HTTP 请求；
- **密钥**：KMS/Secrets Manager，DB/日志/前端无明文；MCP 子进程独立环境；禁止宿主 keychain；
- **管理面**：BFF 服务端会话、HttpOnly/Secure/SameSite Cookie、CSRF、CSP、OIDC 组映射、RBAC；
- **审计**：回调、授权决策、工具调用、审批、配置发布/回滚、插件变更、DLQ 重放、密钥访问均落审计；
- **数据**：按保留期清理原始报文/内容；日志脱敏；大结果权限化下载/签名 URL 短期有效。

### 7.5 可观测性指标与日志

- Trace 贯穿 `traceparent`：WPS callback → outbox → Kafka → run → tool/approval → outbound；
- 结构化日志字段：`service`, `trace_id`, `run_id`, `conversation_id`, `event_id`, `tool_name`, `identity_type`, `duration_ms`, `outcome`, `error_code`；禁止记录 token/secret/完整敏感正文；
- 指标：
  - ingress：请求数、验签/解密失败、ACK 延迟、重复率、DB 失败；
  - outbox：pending、最老消息年龄、发送延迟、DEAD；
  - Kafka：consumer lag、处理耗时、重试/DLQ；
  - run：活跃 run、状态分布、lease 超时、最大轮次/token、工具错误、审批等待；
  - MCP：进程数/池使用率、启动耗时、超时、重启、排队、schema 变更；
  - model：QPS、token、延迟、fallback、限流、成本；
  - outbound：发送速率、WPS 限流、未知结果、失败分类；
- 健康检查区分 liveness/readiness；启动时校验数据库/Kafka/依赖连接，必要时只摘除流量不退出。

### 7.6 测试与质量保障

- **单元测试**：签名/解密、状态机、Policy 规则、参数哈希、release 分桶/回滚、内容分段/脱敏、幂等冲突；
- **契约测试**：OpenAPI schema、Kafka event schema、MCP tools/list/call 样本、WPS 回调固定样本、错误码；
- **集成测试**：Testcontainers（PostgreSQL/Redis/Kafka/MinIO）；mock WPS HTTP server；mock MCP stdio；fake model provider；
- **端到端**：challenge → 入站 → outbox → Kafka → run → MCP → 审批 → 出站；重复回调、进程崩溃、lease 过期、DLQ 重放；
- **非功能**：回调/worker 压测（k6）、MCP 进程上限/回收、模型限流、数据库慢查询、Kafka 故障、恢复演练；
- **安全测试**：签名重放、参数篡改、审批绕行、越权用户/跨用户读取、未授权工具/schema 注入、提示注入、secret 泄露扫描；
- 测试数据禁止使用真实生产密钥和真实用户敏感数据；PoC 使用测试应用和 dummy token。

---

## 8. 实现顺序与里程碑

| 阶段 | 后端交付 | 退出标准 |
|---|---|---|
| M0 契约与骨架 | monorepo、`contracts`、`db` 迁移、`config`/`observability`、CI、测试容器工具 | 本地一键启动依赖；空服务健康检查通过 |
| M1 入站链路 | `wps-ingress-gateway`（mock 适配器）、inbound/outbox、relay、dispatcher 创建 run | mock WPS 回调 → PG/Kafka → run 状态可查询；重复回调幂等 |
| M2 控制面与发布 | `control-plane-api`、App/Bot、AgentVersion、config release、BFF OIDC/RBAC、最小配置 API | 管理 API 可创建草稿、校验、发布/回滚；审计可查 |
| M3 运行链路 | `agent-worker` executor + Pi 适配 + Policy/Approval + `mcp-gateway` + Token Broker + mock MCP/模型 | 单 run 完成只读工具调用；写工具触发审批并恢复；取消/超时/崩溃恢复验证 |
| M4 出站与运营 | `outbound-worker`、WPS SDK、审批卡片、DLQ、ops-audit API、运行状态接口 | 单聊/群聊回复、卡片更新、限流/重试/未知结果分类；DLQ 可查可重放 |
| M5 热插拔与治理 | MCP/Skill 注册与版本、schema diff、受信插件、配置 canary/回滚、指标/审计导出 | 新 run 使用新 release、旧 run 固定旧版本；插件停用/回滚可审计 |
| M6 容量与加固 | HPA/压测、MCP 池化、Kafka/DB 故障演练、安全测试、备份恢复 | 达到主设计 17.6 压测基线；关键故障有运行手册 |

**首批待 PoC 确认的实现输入：**

1. WPS 各类回调的真实签名头/字段/响应体；challenge 路径与验证要求；
2. `wps365-cli mcp serve` 的 per-process token 注入方式、退出/重启行为、工具 schema 形态；
3. Pi Agent 的模型 provider 接口、会话 JSONL 读写、hook 语义与 MCP 加载方式；
4. 企业 OIDC 组/角色映射、KMS/对象存储/数据库的实际产品与网络边界；
5. 是否需要平台直接实现部分 delegated WPS API（尤其 CLI 无法安全注入 token 时）。

---

## 9. 与主设计、前端设计的对应关系

- 主设计 `docs/enterprise-wps-agent-platform-design.md`：产品范围、业务链路、安全原则、规模假设；
- 本文：后端服务边界、数据表/事务、API、运行态状态机、实现顺序；
- 前端设计 `docs/enterprise-wps-agent-platform-frontend-design.md`：管理台信息架构、页面交互、状态/流式/权限、测试与交付；
- 所有页面权限、API 路径、字段命名以本文第 6 节和 `packages/contracts` 生成的 OpenAPI 为准。
