# 企业级 WPS 365 Agent 平台前端管理台设计

| 项目 | 内容 |
|---|---|
| 文档版本 | v0.1（实现设计草案） |
| 状态 | 待评审 |
| 日期 | 2026-12-25 |
| 关联设计 | `docs/enterprise-wps-agent-platform-design.md`、`docs/enterprise-wps-agent-platform-backend-design.md` |
| 产品形态 | 内网管理/运营/审计 Web Console（SPA） |
| 使用者 | 平台管理员、应用管理员、Agent 开发者、运营人员、审计员 |
| 推荐技术栈 | React + TypeScript + Vite + TanStack + Tailwind/Radix + ECharts |

> 前端只服务管理台，不服务终端员工聊天。终端员工只通过 WPS 机器人/卡片交互；管理台的所有数据都经 `console-bff` 提供，浏览器不直接访问内部服务、数据库或 WPS API。

---

## 1. 设计目标与边界

### 1.1 目标

1. 让单部署实例的 WPS App / Bot / 主 Agent 可配置、可版本发布、可回滚；
2. 让 MCP server、Skill 包、受信 Pi 插件可以注册、启停、灰度、回滚和观察健康；
3. 让运行、会话、审批、DLQ、配置发布和审计可见、可定位、可操作；
4. 让几万内网用户场景下的系统状态、服务负载、队列与 MCP 进程可实时/历史观测；
5. 通过清晰的信息架构和高权限确认机制，避免误操作、密钥泄露和绕过审批。

### 1.2 前端不做的事

- 不提供终端用户聊天入口；
- 不在浏览器保存 WPS/模型密钥、access token、refresh token；
- 不直接调用 WPS API、Kafka、PostgreSQL、MCP 进程；
- 不在前端实现权限判断的唯一防线；所有权限都在 BFF/后端校验；
- 不将不可信 WPS 文档/邮件/消息内容按原始 HTML 注入页面；
- 不做多租户切换/租户管理（单部署实例单应用/Bot）。

### 1.3 关键体验原则

| 原则 | 落地方式 |
|---|---|
| 单实例、强状态可见 | 顶部常驻当前 App/Bot、当前 active release、canary、回调/服务健康 |
| 配置先验证再发布 | 草稿 → 校验 → 发布候选 → 灰度 → 激活/回滚；发布前展示影响面 |
| 活跃 run 不被配置突变 | 发布/回滚弹窗明确显示“新 run 生效，X 个活跃 run 固定旧版本” |
| 操作危险但可恢复 | 高风险操作确认弹窗展示影响/目标/原因输入/回滚入口，服务端二次校验 |
| 实时优先、历史可查 | SSE 更新实时计数和时间线；历史图表按时间范围查询 |
| 信息密集但不混乱 | 统一表格/筛选/详情抽屉/页头操作区；状态颜色和文案一致 |
| 权限透明 | 无权限动作不显示或禁用并提示原因；服务端 403 有明确反馈 |

---

## 2. 技术选型与工程结构

### 2.1 推荐技术栈

| 层 | 选型 | 说明 |
|---|---|---|
| 构建 | Vite 7+、TypeScript strict | 快速构建；管理台为 SPA |
| UI | React 19、Tailwind CSS、Radix UI primitives 或 shadcn/ui | 可访问性基础好；组件可控 |
| 路由 | TanStack Router | 类型安全路由、search params 校验、嵌套布局 |
| 服务端状态 | TanStack Query | 缓存、分页、失效、SSR 不涉及；统一错误/重试 |
| 本地/UI 状态 | Zustand（极小范围）+ React state | 仅侧栏/抽屉/主题等 UI 状态；不复制服务端数据 |
| 表单 | React Hook Form + Zod（共享 `packages/contracts`） | 与后端同一 schema；错误映射 |
| 表格 | TanStack Table | 排序/筛选/列显隐；大数据量虚拟化 |
| 图表 | Apache ECharts | 多指标时间序列、堆叠/面积图、下钻；按需加载 |
| API 客户端 | OpenAPI 生成（openapi-typescript 或 orval） | 与后端 `packages/contracts` 同步；禁止手写重复 DTO |
| 实时 | SSE（`fetch` 流或 EventSource） | 运行/审批/负载实时增量；REST 负责命令 |
| 测试 | Vitest + React Testing Library + MSW + Playwright | 单元/集成/E2E/无障碍 |
| 质量 | ESLint、Prettier、TypeScript strict、`axe` | 提交前检查；生产 source map 私有 |

> 若团队已有设计系统/组件库，可替换 Tailwind/Radix，但需保持本设计中的页面结构、状态模型、API 契约和权限规则。图表库可替换，但实时/历史数据分离原则不变。

### 2.2 工程目录

```text
apps/web-console/
├── src/
│   ├── app/
│   │   ├── router.tsx          # 路由树、权限守卫、错误边界
│   │   ├── layouts/            # AppShell、AuthLayout
│   │   └── providers.tsx       # QueryClient、主题、Toast、权限上下文
│   ├── features/
│   │   ├── auth/               # 登录跳转、会话、当前主体、权限
│   │   ├── overview/           # 总览
│   │   ├── app-bot/            # 应用与 Bot 配置
│   │   ├── agents/             # Agent Studio、版本、测试对话
│   │   ├── releases/           # 配置发布/差异/回滚
│   │   ├── plugins/            # MCP、Skill、Pi 插件
│   │   ├── conversations/      # 会话
│   │   ├── runs/               # run 列表、时间线、取消/重试
│   │   ├── approvals/          # 审批中心
│   │   ├── ops/                # DLQ、kill switch、运行状态/负载
│   │   ├── audit/              # 审计检索/导出
│   │   ├── models/             # 模型路由、供应商状态、配额
│   │   └── security/           # 角色、密钥引用、保留/DLP、回调安全
│   ├── components/
│   │   ├── ui/                 # Button/Input/Dialog/Table/Badge...
│   │   └── domain/             # StatusBadge、RiskBadge、TraceId、JsonViewer、Timeline、DiffViewer、MetricCard、ReleaseSelector
│   ├── lib/
│   │   ├── api/                # 生成的 client + fetch 包装（CSRF、幂等、错误）
│   │   ├── stream/             # SSE 连接、事件分发、断线重连
│   │   ├── permissions/        # 权限常量/守卫/助手
│   │   ├── format/             # 时间、数字、脱敏、状态文案
│   │   └── validation/         # Zod 表单/查询参数 schema
│   ├── styles/                 # tokens、全局样式、主题
│   └── main.tsx
├── e2e/                        # Playwright
├── public/
└── vite.config.ts
```

**边界规则：**

- `features/*` 之间不互相 import 页面组件；共享组件放 `components/domain`，共享数据访问放 `lib/api`；
- 页面状态优先放 URL（筛选/分页/时间范围）与 Query cache；禁止把所有列表复制进 Zustand；
- 所有 API 类型由 OpenAPI 生成；若后端字段变更，CI 的 contract check 失败；
- 任何会改变运行状态/配置的操作，必须走 `features/*/api` 封装的 mutation，不在组件里裸写 fetch。

### 2.3 权限模型

前端权限来自 `GET /api/v1/auth/me` 的 `permissions`（最小可用权限字符串），不以角色名称硬编码页面逻辑。角色用于展示，权限用于判断。建议权限字符串：

```text
deployment:read
app:read        app:write
bot:read        bot:write
agent:read      agent:write      agent:test
release:read    release:publish  release:rollback
plugin:read     plugin:manage    plugin:approve
run:read        run:cancel       run:retry
approval:read   approval:decide
ops:read        ops:dlq:replay   ops:switch
audit:read      audit:export
model:read      model:write      quota:write
security:manage
```

前端只做展示控制；后端仍需独立校验（BFF 与业务 API 都不能信任前端）。

---

## 3. 信息架构与路由

### 3.1 顶层导航

```text
总览
配置
  ├── 应用与 Bot
  ├── Agent Studio
  ├── 配置发布
  ├── MCP 服务
  ├── Skill 包
  └── Pi 插件
运行
  ├── 会话
  ├── 运行记录
  ├── 审批中心
  └── 运行状态与负载
运营与治理
  ├── DLQ / 重放
  ├── 审计中心
  ├── 模型与配额
  └── 安全与权限
```

导航按角色裁剪可见项：例如审计员只看到总览（只读摘要）、运行（只读）、审计中心；Agent 开发者可见 Agent Studio、测试对话、运行（脱敏），但无发布/密钥/插件审批权限。

### 3.2 路由表

| 路由 | 页面 | 主要 API（经 BFF） | 关键权限 |
|---|---|---|---|
| `/login` | 登录过渡/错误页 | `GET /api/v1/auth/login` 重定向 | 公开 |
| `/` | 总览 | `GET /runtime/overview`、`GET /runs`、`GET /approvals`、`GET /runtime/stream` | 登录 |
| `/app` | 应用与 Bot | `GET/PUT /app`、`GET/PUT /bot`、`POST /app/test-connection` | `app:*`/`bot:*` |
| `/agents` | Agent Studio 入口/主 Agent | `GET /agents`、`GET /agents/{id}` | `agent:read` |
| `/agents/:agentId` | Agent Studio 配置/版本/测试 | versions、validate、test、release API | `agent:write`/`agent:test` |
| `/releases` | 配置发布历史/差异/回滚 | `GET/POST /config-releases`、canary/activate/rollback | `release:*` |
| `/plugins/mcp` | MCP 服务列表/健康/版本 | `/mcp-servers`、`/tools`、`/validate`、`/disable` | `plugin:*` |
| `/plugins/mcp/:id` | MCP 详情/工具 schema/连接 | `/mcp-servers/{id}`、`/mcp-servers/{id}/tools` | `plugin:read` |
| `/plugins/skills` | Skill 包上传/审核/启停 | `/skills*` | `plugin:*` |
| `/plugins/plugins` | 受信 Pi 插件 | `/plugins*` | `plugin:*` |
| `/conversations` | 会话列表 | `GET /conversations` | `run:read` |
| `/conversations/:id` | 会话消息/上下文摘要 | `GET /conversations/{id}`、`/messages` | `run:read` |
| `/runs` | 运行记录列表 | `GET /runs` | `run:read` |
| `/runs/:runId` | 运行时间线/工具/审批 | `GET /runs/{id}`、`/timeline`、`/stream` | `run:read` |
| `/approvals` | 审批中心 | `GET /approvals`、`POST .../decision` | `approval:*` |
| `/runtime` | 运行状态与负载 | `/runtime/overview`、`/runtime/metrics`、`/runtime/services`、`/runtime/stream` | `ops:read` |
| `/ops/dlq` | DLQ/重放 | `/dlq`、`/dlq/{id}/replay` | `ops:dlq:replay` |
| `/audit` | 审计中心 | `/audit-logs`、`/audit-exports` | `audit:read` |
| `/models` | 模型路由/供应商/配额 | `/model-routes`、`/quotas` | `model:read` 等 |
| `/security` | 角色/密钥引用/保留/DLP/kill switch | `/admin-users`、`/roles`、`/role-bindings`、`/ops/switches`、secrets 写接口 | `security:manage` 等 |
| `/*` | 403/404/错误页 | — | — |

### 3.3 全局布局

```text
+----------------------------------------------------------------------+
| Logo | 部署：prod  |  App: app_xxx  Bot: bot_xxx  | Active: r42  Canary: r43 5% |
|                                    | 回调/服务健康  | 用户/角色/退出          |
+----------------------------------------------------------------------+
| 导航 | 页面标题 + 副标题 + 页面操作区                                  |
|      | 筛选/时间范围/搜索（优先同步 URL）                             |
|      | 页面主体：表格/表单/图表/时间线                                  |
|      | 右侧抽屉/弹窗：详情、发布确认、差异、上传、审计                   |
+----------------------------------------------------------------------+
```

- 顶部状态条中的 `Active/Canary` 可点击跳转 `/releases`；健康红点点击跳转 `/runtime`；
- 顶部环境标识（`local/staging/prod`）必须明显，避免在错误环境发布配置；
- 全局搜索只做路由/实体定位（会话、run、审批、审计 trace），不直接显示敏感内容；
- 页脚/错误区域显示 `trace_id` 复制按钮，方便排查。

---

## 4. 视觉与组件规范

### 4.1 设计语言

- 企业运营工具风格：高信息密度、清晰层级、低装饰；
- 默认浅色主题，支持深色（读取系统/用户偏好）；颜色只表达状态，不用于装饰；
- 状态色统一语义：成功/运行中/等待/失败/禁用/警告/未知；不要同一状态在不同页面用不同颜色；
- 数字使用等宽字体（表格/指标）；时间显示本地时区，详情展示 UTC；
- 危险操作使用明确动词（“发布 release”“回滚到 r41”“重放 DLQ 消息”“停用 MCP server”），禁止模糊“确定”。

### 4.2 基础组件（必须有）

| 组件 | 用途 | 关键行为 |
|---|---|---|
| `PageHeader` | 页面标题/说明/操作 | 操作按权限显示；危险按钮与普通按钮区分 |
| `StatusBadge` | 服务/run/审批/插件状态 | 颜色+文案+可选 tooltip；不可只靠颜色区分 |
| `RiskBadge` | 工具/审批风险 | `read`/`write`/`high-risk`；显示审批要求 |
| `DataTable` | 列表 | 服务端分页；可选虚拟化；列显隐；行点击进详情 |
| `FilterBar` | 筛选 | 筛选写回 URL；支持重置；避免每次输入都请求（防抖） |
| `JsonViewer` | 参数/结果/事件 | 折叠、搜索、复制；默认脱敏；限制大对象渲染 |
| `DiffViewer` | Agent/配置/Skill 版本差异 | 并排/统一 diff；高亮危险变更（工具增删、审批放宽） |
| `Timeline` | run 执行轨迹 | 步骤状态、耗时、工具/审批/模型事件；支持跳到授权/审计 |
| `MetricCard` | 运行状态 KPI | 当前值、趋势、阈值状态、时间范围 |
| `ConfirmDialog` | 高风险确认 | 展示影响面、目标版本、活跃 run 数、回滚入口；要求 reason（必要时输入资源名） |
| `UploadDropzone` | Skill/包上传 | 校验类型/大小；上传进度；服务端扫描状态 |
| `EmptyState`/`ErrorState` | 空/错误 | 提供下一步操作；错误展示 trace_id |
| `Toast` | 结果反馈 | 成功简洁；失败保留错误码/trace_id |

### 4.3 状态与反馈

- 所有异步页面必须有 loading skeleton、空状态、错误重试；
- 列表查询失败保留已加载数据并提示可重试；
- 写操作按钮提交中禁用，防双击；若网络超时，用 `Idempotency-Key` 重试同一请求；
- 后台任务（导出/扫描/DLQ 重放）显示 Job 状态与进度，不阻塞页面；
- 长文本/大 JSON 默认收起；敏感字段脱敏，按权限展开。

---

## 5. 页面详细设计

### 5.1 总览 `/`

**目标**：10 秒内回答“当前服务是否正常、Agent 是否在运行、有没有需要处理的审批/告警”。

**布局：**

1. **顶部状态条**：App/Bot、active/canary release、回调健康、Kafka/Worker/MCP 健康；
2. **KPI 卡片**：今日会话、活跃 run、run 成功率、回调 ACK p99、待审批数、DLQ 数、平均首响/最终回复；
3. **趋势图**：近 24h 回调 QPS/延迟、run 状态分布、活跃 run/排队、模型 token 成本；
4. **待处理列表**：待审批（按风险排序）、DLQ 新消息、失败 run、最近发布/回滚；
5. **系统依赖健康矩阵**：Ingress、Outbox、Kafka、Worker、MCP、Model Gateway、WPS API、PostgreSQL、Redis、对象存储。

**交互：**

- 卡片点击带筛选跳转（例如“待审批” → `/approvals?status=PENDING`）；
- 实时数据通过 `GET /runtime/stream` 更新计数/健康；图表历史按时间范围查询；
- 顶部/卡片显示“最后更新”时间，SSE 断线时降级为轮询并提示“实时连接已断开”。

**权限：** 所有登录用户可见摘要；运营/管理员可看到 DLQ/运行详情入口；审计员跳转只读页面。

### 5.2 应用与 Bot `/app`

**目标**：配置单部署实例的 WPS App 和 Bot，确认回调与 scope 可用。

**页面结构：**

- **WPS App 区块**：App ID、名称、回调地址、事件/卡片类型、scope 列表、密钥引用/指纹、最近验证时间；
- **Bot 区块**：Bot ID、名称、可见范围、单聊/群聊策略、默认回复/欢迎语、卡片模板、默认 Agent 版本；
- **连通性检查**：`测试连接` 按钮调用后台，展示成功/失败分类（凭据、scope、回调、网络）；
- **回调验签测试**：粘贴/选择 fixture，使用当前配置验签/解密（不展示 secret），返回结果与错误码；
- **危险区**：更新密钥引用/轮换入口；仅管理员可见；不显示明文。

**交互与保存：**

- 表单保存用 `PUT /app` / `PUT /bot` + `If-Match`；保存前展示将被修改的字段摘要；
- 更新密钥值走写接口 `POST /secrets/{ref}`（write-only），提交后只刷新指纹/更新时间；
- 切换 Bot 默认 Agent/卡片模板时需要创建/发布新 release（或提示后续发布）；
- 页面明确说明“应用/Bot 配置修改不会影响正在运行的 run；新 run 使用激活 release 的配置快照”。

**权限：** `app:read`/`bot:read` 查看；`app:write`/`bot:write` 编辑；密钥写入仅 `security:manage` 或平台管理员。

### 5.3 Agent Studio `/agents/:agentId`

**目标**：安全地配置主 Agent，测试草稿，管理版本并提交发布。

**布局：左右分栏（宽屏）+ 顶部版本栏**

左栏配置区：

1. **基本信息/提示词**：名称、描述、System Prompt（Markdown 编辑器/预览；禁止插入 secret 变量）；
2. **模型路由**：选择已验证的 model route；显示供应商/模型/fallback；无法用时禁用；
3. **工具与 MCP**：按域分组的工具选择器；展示工具名、风险等级、身份要求（app/delegated）、审批要求；
   - 写工具默认不勾选；勾选需确认并展示审批规则；
   - 新 MCP 工具/schema 变更高亮；
4. **Skill 与插件**：选择已审核 Skill 版本；插件只读/受控选择（首期不可自由启用未审核插件）；
5. **审批策略**：只读自动/写操作用户确认/高风险管理员审批；审批人范围；禁止把必审写工具设为“自动放行”；
6. **限额**：单 run 最大轮次、最大工具调用、最大时长、token 预算、输出大小。

右栏测试区：

- 测试对话面板；顶部明确标识“草稿测试 / 未发布”，默认使用 mock/只读工具；
- 写工具测试默认关闭；开启需显式确认，仍走模拟/审批，且不会向真实 WPS 用户发送消息；
- 显示本次测试命中的工具、参数摘要、策略决策、耗时、模型/token；
- 测试结果仅当前管理员可见，不写入生产会话/消息（或写入独立 test 命名空间并按保留期清理）。

顶部/版本栏：

- 当前草稿版本、最近发布版本、当前 active/canary release；
- 操作：`校验`、`保存草稿`、`提交发布`（进入 `/releases` 发布流程）、`查看差异`；
- 已发布版本只读；修改必须基于其创建新版本；
- 校验结果按项展示（schema、工具、MCP 工具存在性、Skill 依赖、模型路由、审批策略风险）。

**权限：** `agent:read` 查看；`agent:write` 编辑/校验；`agent:test` 测试；`release:publish` 发布（开发者只提交评审）。

### 5.4 配置发布 `/releases`

**目标**：以不可变版本发布/灰度/回滚，避免热插拔影响活跃 run。

**页面结构：**

- 发布历史表：release_no、基于 Agent 版本、MCP/Skill 变更摘要、状态（CANDIDATE/CANARY/ACTIVE/ROLLED_BACK）、灰度比例、发布人、时间；
- 当前部署状态卡：active release、canary release/百分比、活跃 run 数、固定旧 release 的活跃 run 数；
- 详情抽屉：配置快照、`content_hash`、校验结果、与当前 release 的 Diff（突出工具增删/审批放宽/Skill 变化）；
- 操作：`创建候选`（来自 Agent Studio）、`开始灰度`、`调整灰度`、`激活`、`回滚`。

**发布/回滚交互：**

1. 点击操作后打开 `ConfirmDialog`；
2. 展示影响面：
   - 新 run 将使用的版本；
   - 当前活跃 run 数及保持旧版本的数量；
   - 变更摘要/风险提示；
   - 回滚目标 release；
3. 要求选择/输入原因（高风险需输入 release 编号确认）；
4. 后端校验权限/Release 状态/内容哈希；成功后刷新页面并通过 SSE 收到配置变更；
5. 失败显示具体错误码（如 `MCP_TOOL_SCHEMA_CHANGED`），不关闭弹窗；
6. 历史与 diff 永久可查，回滚也产生审计事件。

**权限：** `release:read` 查看；`release:publish` 灰度/激活；`release:rollback` 回滚。

### 5.5 插件与热插拔

#### MCP 服务 `/plugins/mcp`

- 列表：名称/版本、transport、domains、exposure、状态、健康、工具数、schema 变更、最近验证；
- 详情：配置摘要（密钥只显示引用）、连接/健康状态、工具列表（名称、风险、身份要求、schema 查看）、最近健康检查、依赖的 Skill；
- 操作：
  - 注册/更新 MCP 配置版本（表单/JSON 编辑器；环境变量只接受 secret ref）；
  - 校验：连接、`tools/list`、schema diff；
  - 紧急停用（需二次确认；说明会立即影响新 run 调用并告警活跃 run）；
  - 重连/刷新工具列表（仅管理/调试）；
  - 配置变更通过创建新版本 + 发布 release 生效，不在已引用版本上直接改。

**Schema Diff 抽屉：** 新增/删除工具、参数变化、身份要求变化；高风险变化（新增写工具、扩大 scope）必须显式确认后才能用于发布。

#### Skill 包 `/plugins/skills`

- 列表：名称/版本、来源、校验和、扫描/审核状态、是否被当前 release 引用；
- 上传流程：
  1. 拖拽/选择包 → 调用 `POST /skills/uploads` 获取预签名 URL → 上传并显示进度；
  2. finalize 登记 → 显示 manifest 解析结果、文件清单、大小；
  3. 点击扫描 → 展示扫描结果（可执行文件、路径穿越、过大等）；
  4. 管理员审核通过 → 可在 Agent Studio/Release 中引用；
- 详情：版本、依赖工具、被哪些 release 引用、审计记录；
- 操作：停用（需确认）；已发布内容不可修改，只能上传新版本。

#### Pi 插件 `/plugins/plugins`

- 首期主要作为只读/受控注册表：展示内置/签名插件的名称、版本、签名/信任状态、兼容 Pi/运行时的版本、启停状态；
- 不提供任意代码上传/在线编辑；
- 启用/停用需 `plugin:manage` 或更高权限；说明新 run 生效、活跃 run 固定旧版本；必要时滚动升级 Worker；
- 显示插件健康与崩溃/加载失败日志摘要（脱敏）。

### 5.6 会话与运行

#### 会话 `/conversations`

- 筛选：会话类型（单聊/群聊）、用户、Bot、时间、是否有活跃 run、是否共享上下文；
- 列表：会话标识/用户、渠道、最近消息时间、活跃 run、消息数、状态；
- 详情：会话元数据、消息时间线（摘要/引用）、关联 run、权限说明（群聊默认按用户隔离的提示）；
- 敏感正文按权限脱敏/折叠；不直接渲染 HTML。

#### 运行记录 `/runs`

- 列表：run ID、会话/用户、状态、Agent 版本、fixed release、耗时、工具调用数、错误码、创建时间；
- 筛选/排序：状态、时间、用户、agent_version、config_release、错误码；
- 操作：查看详情、取消（`run:cancel`）；重试仅在某些安全状态可用，按钮需禁用说明原因。

#### 运行详情 `/runs/:runId`

- 顶部状态条：状态、会话/用户、fixed config release、trace_id、开始/结束、错误码、取消按钮；
- **时间线**：消息 → 模型轮次 → 工具调用（名称/风险/身份/耗时/结果摘要）→ 审批（等待/通过/拒绝/过期）→ MCP 调用 → 出站；
- 实时：进入页面订阅 `GET /runs/{id}/stream`；状态变化/新步骤实时追加；断线重连用 `Last-Event-ID`；
- 详情抽屉：步骤输入/输出摘要、参数哈希、关联审批/审计、raw_ref（按权限下载/查看）；
- 取消：打开确认弹窗，说明“写工具执行中的 run 取消可能得到 UNKNOWN 结果，需人工核对”；提交后显示取消中/已取消；
- 重试：仅对未执行写副作用的安全失败开放；若存在 `UNKNOWN` 写操作，禁用并要求人工处理；
- 与审批/审计/Trace 相互跳转。

### 5.7 审批中心 `/approvals`

**目标**：让审批人快速理解“要做什么、对什么资源、风险多大”，并安全决策。

- 列表：待审批/历史；列：风险等级、工具、发起用户/会话、目标资源摘要、请求时间、过期倒计时、状态；
- 筛选：状态、风险、工具、时间；
- 详情抽屉：
  - 工具名、风险、Agent 版本、fixed release、run 链接；
  - 参数摘要（JSON viewer，敏感字段脱敏）；
  - 目标资源（日历/文档/消息/邮件等外部 ID、名称）；
  - 审批人范围与权限校验结果；
  - 过期时间、关联审计/trace；
  - 关联 run 时间线预览（不泄露无关会话）。
- 决策：
  - `批准` / `拒绝` + 原因（拒绝必填；批准可选）；
  - 提交前二次确认（显示参数哈希/目标资源）；
  - 调用 `POST /approvals/{id}/decision`，带 `Idempotency-Key` 和 `parameter_hash`；
  - 失败处理：`APPROVAL_EXPIRED`、`APPROVAL_ALREADY_DECIDED`、`PARAMETER_HASH_MISMATCH`、`FORBIDDEN` 等明确提示并刷新详情；
  - 实时更新：SSE 收到新增/状态变化时更新列表/待办计数；不自动批准；
- 与 WPS 卡片审批共用后端决策服务；页面显示“卡片端已处理”状态；
- 权限：`approval:decide` 仍需后端校验审批人范围；审计员只读。

### 5.8 运行状态与负载 `/runtime`

**目标**：现代化的系统运行与容量观测面板，支持实时和故障排查。

**布局：**

1. **顶部控制**：时间范围（最近 15m/1h/6h/24h/7d）、自动刷新/实时开关、暂停/恢复；
2. **KPI 卡片**：回调 ACK p99、Kafka lag、活跃 run、排队 run、Worker 利用率、MCP 活跃进程、模型错误率、DLQ 数；
3. **服务健康矩阵**：Ingress、Outbox Relay、Kafka、Worker（分池）、MCP Gateway、Model Gateway、Outbound、PostgreSQL、Redis、对象存储、WPS API；状态/延迟/错误；
4. **趋势图表**：
   - 回调 QPS 与 p50/p95/p99；
   - 活跃/排队 run、run 状态堆叠；
   - Worker 并发/CPU/内存；
   - Kafka lag / Outbox 最老消息年龄；
   - MCP 进程数与工具超时；
   - 模型 token/成本/fallback；
   - WPS 限流/发送失败；
5. **下钻**：点击指标/服务跳转带时间范围过滤的运行列表、DLQ、MCP 详情；
6. **实时事件流**：最近告警/状态变化（不刷屏，按类别折叠）。

**交互/数据：**

- 实时计数通过 `GET /runtime/stream`；历史曲线通过 `GET /runtime/metrics` 查询，按时间范围降采样；
- SSE 断线自动退避重连，显示延迟/断线状态；切到后台标签页可降频/暂停；
- 图表展示加载/空/错误状态；ECharts 按路由懒加载；
- 运维操作（暂停/排空/回滚/DLQ 重放）不在本页隐式执行，跳转到对应受控操作。

### 5.9 运营与 DLQ `/ops/dlq`

- 概览：各 Topic lag、DLQ 数量、最近失败原因；
- 列表：Topic、Key、错误摘要、重试次数、首次/最近出现、状态；
- 详情抽屉：脱敏 payload、错误堆栈摘要、关联 run/event、重放影响；
- 重放：
  - 打开确认弹窗，展示目标 Topic/消息数/是否涉及写工具；
  - 涉及写工具的 DLQ 消息默认禁止重放或需更高审批；
  - 输入原因，调用 `POST /dlq/{id}/replay`，返回异步 Job；页面轮询/订阅进度，完成后刷新；
  - 记录操作人、原因、结果、审计链接；
- 权限：查看 `ops:read`；重放 `ops:dlq:replay`；写操作重放需额外策略。

### 5.10 审计中心 `/audit`

- 筛选：时间、actor、action、resource、trace_id、结果；
- 列表：时间、actor、action、resource、结果、trace_id、详情；
- 详情抽屉：完整审计字段（脱敏）、关联 run/审批/发布/插件变更；
- 导出：选择筛选条件 → 创建异步 Job → 完成后提供一次性签名下载链接；
- 只读：无编辑/删除按钮；审计员可导出，其他角色需 `audit:export`；
- 默认保留查询条件在 URL，支持复制分享链接（不包含敏感正文）。

### 5.11 模型与配额 `/models`

- 模型路由表：名称、主模型/fallback、超时、限流、健康、是否被当前 release 引用；
- 供应商状态：可用性、延迟/错误率、限流；不显示 key；
- 路由编辑：创建新版本/草稿，测试路由（后台调用，不暴露密钥），发布需 release 流程；
- 配额：应用/用户/Agent 维度限额、当前用量、调整记录；
- 用量图表：token、成本、错误、fallback；时间范围；
- 权限：`model:read` 查看；`model:write`/`quota:write` 编辑；发布受 release 权限约束。

### 5.12 安全与权限 `/security`

- 角色与绑定：内置角色、用户/组绑定、最近变更；
- 密钥引用：名称/引用、用途、状态、末四位指纹、最后轮换时间；更新走 write-only 表单；不显示原值；
- OIDC/SSO 信息：issuer/client 配置摘要、登录测试；实际密钥不在页面展示；
- 数据保留/DLP：原始报文/消息/审计保留期、脱敏规则摘要；修改需高权限与审计；
- Kill switch：写工具/插件/后台任务的部署级开关；显示当前状态、操作人、时间；开启/关闭需二次确认；
- 回调安全：回调 URL、当前验签模式、最近失败统计、轮换密钥入口；
- 权限：`security:manage` 或平台管理员；审计员只读安全审计视图。

---

## 6. 数据获取、状态与实时设计

### 6.1 Query key 与缓存

| 数据 | Query key 示例 | 刷新策略 |
|---|---|---|
| 当前主体/权限 | `["me"]` | 页面加载/登录后；会话过期刷新 |
| 部署摘要 | `["deployment"]` | 配置变更/SSE 事件后失效 |
| 应用/Bot | `["app"]`, `["bot"]` | 保存后失效；SSE release 变化失效 |
| Agent 版本 | `["agents", agentId, "versions"]` | 创建/校验后失效 |
| Release | `["releases"]`, `["release", id]` | 发布/灰度/回滚后失效 |
| MCP/Skill/插件 | `["mcp-servers"]`, `["skills"]` 等 | 注册/校验/停用后失效 |
| Run 列表/详情 | `["runs", filters]`, `["run", id]` | SSE 增量更新；操作后失效 |
| Run 时间线 | `["run", id, "timeline"]` | SSE 追加/失效 |
| 审批 | `["approvals", filters]`, `["approval", id]` | SSE/决策后失效 |
| 运行指标 | `["runtime", "metrics", range]` | 时间范围变化/定时刷新（非 SSE 高频） |
| 审计/DLQ | `["audit", filters]`, `["dlq", filters]` | 分页/筛选；操作后失效 |

- 默认 `staleTime`：静态/详情 30s，运行/审批 5～10s；实时页面依赖 SSE 或短轮询；
- 变更后精确失效相关 key，不调用 `invalidateQueries()` 清空全部缓存；
- 分页使用 cursor，不用无限列表堆积；表格筛选/分页/排序同步 URL。

### 6.2 表单与并发控制

- 表单 schema 来自共享 Zod；客户端校验只是体验优化，服务端错误按字段/全局映射；
- 编辑配置类资源时保存 `etag`，提交带 `If-Match`；409 时提示“已被他人修改”，提供重新加载/查看差异，不覆盖他人修改；
- 提交按钮防重复；每次提交生成/复用 `Idempotency-Key`，网络重试使用同一 key；
- 离开未保存表单时提示；危险操作弹窗不能在提交中关闭；
- 发布/回滚后展示服务端返回的新 release 与影响摘要，不靠前端推算。

### 6.3 SSE 实时连接

建议 BFF 提供按域分组的 SSE 端点：

```text
GET /api/v1/runtime/stream       # 运行状态/负载/告警
GET /api/v1/runs/{runId}/stream  # 单 run 时间线
GET /api/v1/events/stream        # 审批/发布/插件/会话通知（可选统一流）
```

**约定：**

- 连接同源 Cookie 认证；BFF 按权限过滤事件，不能把未授权事件发给浏览器；
- 事件格式：

```text
id: 1766666400-42
event: run.updated
data: {"run_id":"uuid","status":"RUNNING","seq":12,"updated_at":"..."}

```

- 支持 `Last-Event-ID` 断线续传；服务端事件有保留窗口/序号，过期时客户端刷新查询；
- 连接失败指数退避重连（1s/2s/5s/10s，带抖动）；页面不可见时降频/暂停；
- 浏览器标签页/连接过多时，优先集中到每页 1 个流；不要为每张卡片建立连接；
- 收到事件后更新 Query cache 或触发局部 refetch；事件丢失可定期/重新聚焦时全量刷新；
- 服务端每 15～30s 发送心跳，防止代理超时；代理需禁用缓冲/设置合适超时。

### 6.4 错误处理模型

统一解析后端错误：

```ts
type ApiError = {
  code: string;
  message: string;
  traceId: string;
  details?: Record<string, unknown>;
};
```

- 401：跳转登录或提示会话过期（保留当前路径）；
- 403：展示无权限页/禁用原因，不反复重试；
- 409：版本冲突/状态冲突，展示刷新/差异；
- 422：表单字段错误，定位到字段；
- 429：展示限流提示与 `Retry-After`；
- 5xx：错误状态 + trace_id 复制按钮 + 重试；
- 禁止直接渲染后端 `message` 为 HTML；使用文本插值。

---

## 7. 安全与合规（前端）

- **会话**：会话 Cookie 由 BFF 下发，`HttpOnly`/`Secure`/`SameSite=Lax`；前端不读写 token；退出登录调用后端注销；
- **CSRF**：所有非 GET 请求带 `X-CSRF-Token`（来自 `/auth/me`）；BFF 校验；
- **CSP**：禁止内联脚本和不受信外部脚本；ECharts/字体等静态资源纳入 CSP；`object-src 'none'`、`frame-ancestors 'none'`；
- **XSS**：WPS 消息、文档摘要、邮件、卡片内容、审批理由按纯文本或受控 Markdown 渲染；禁止 `dangerouslySetInnerHTML` 未净化内容；
- **敏感数据**：密钥只显示引用/指纹；用户/会话列表按权限脱敏；导出走服务端一次性 URL；浏览器不缓存敏感响应（敏感接口设置合适缓存策略）；
- **高危操作**：发布/回滚/停用插件/kill switch/DLQ 重放/密钥轮换/角色变更需二次确认、原因、服务端权限与审计；
- **依赖安全**：锁定版本、SCA 扫描、SBOM；第三方脚本最小化；
- **隐私**：生产 source map 不公开；日志/监控不上报页面正文/secret；测试数据不使用真实生产密钥。

---

## 8. 性能与可访问性

- 路由级代码分割；ECharts、Monaco/富文本编辑器、审计导出等重组件懒加载；
- 列表默认服务端分页；超过阈值使用虚拟滚动；避免一次渲染大 JSON/长正文；
- 图表按时间范围和屏幕宽度降采样；实时事件高频更新时合并（throttle）到帧/秒级，不每条事件重绘整页；
- SSE 消息按 `run_id`/指标键批量更新，避免全量 Query cache 失效；
- 图片/附件仅使用受控预览，不把 base64 大图塞进内存；
- 键盘可达：所有按钮/菜单/弹窗可聚焦；Dialog 焦点陷阱与关闭按钮；表格操作有可读标签；
- 颜色对比满足 WCAG AA；状态不只靠颜色（文案/图标）；表单错误与字段关联；
- i18n 预留：文案集中管理，首期中文；时间/数字按 locale 格式化。

---

## 9. 测试与质量保障

### 9.1 测试分层

1. **单元测试**：工具函数（时间/权限/脱敏/状态文案）、表单 Zod、Diff 计算、路径/查询参数解析；
2. **组件测试（RTL）**：
   - 权限隐藏/禁用行为；
   - 发布/回滚确认弹窗影响面；
   - 审批决策错误码映射；
   - 大 JSON/敏感字段脱敏渲染；
   - 空/加载/错误状态。
3. **API 集成测试（MSW）**：基于 OpenAPI mock；覆盖筛选/分页/cursor/冲突/429/403；验证请求头（CSRF、Idempotency-Key、If-Match）；
4. **E2E（Playwright）**：
   - 登录 → 总览 → 应用/Bot；
   - 编辑 Agent → 校验 → 测试对话 → 创建发布 → canary → 激活 → 回滚；
   - 上传 Skill → 扫描 → 审核 → 在 release 引用；
   - MCP 校验/schema diff/停用；
   - run 时间线实时更新 → 取消；
   - 审批批准/拒绝/过期/冲突；
   - DLQ 重放确认与审计；
   - SSE 断线重连/降级；
5. **可访问性/视觉**：axe 检查关键流程；关键页面截图对比（可选）；响应式宽度检查；
6. **契约检查**：CI 拉取后端 OpenAPI，生成客户端并 `tsc --noEmit`；后端破坏性字段变更必须显式升级 API 版本。

### 9.2 关键测试场景

- 无权限用户直接访问受保护 URL → 403 页面，不泄露数据；
- 发布时后端返回 `CONFIG_VERSION_CONFLICT` → 弹窗保留输入并提示重新加载；
- 审批提交重复点击/网络重试 → 后端幂等，UI 不重复显示成功；
- SSE 断开 → 状态提示、退避重连、重新聚焦时刷新；
- 运行包含 `UNKNOWN` 写操作 → 重试按钮禁用且解释原因；
- 大文本/恶意 HTML/脚本内容 → 安全渲染、不执行；
- 深色/浅色主题下状态颜色可区分。

---

## 10. 交付与实施顺序

| 阶段 | 前端交付 | 依赖后端 |
|---|---|---|
| F0 基础设施 | monorepo 路由、设计 tokens、UI 基础组件、API client 生成、MSW、CI | OpenAPI 草案/认证 stub |
| F1 最小管理台 | 登录/会话、总览静态/基础指标、应用与 Bot、Agent Studio 配置/版本、运行列表/详情只读 | M2/M3 管理 API、run 查询 |
| F2 发布与运行 | 配置发布/灰度/回滚、测试对话、run 时间线/取消、审批中心 | M3/M4 |
| F3 热插拔与运营 | MCP/Skill/插件管理、schema diff、DLQ、运行状态/负载图表、SSE | M4/M5 |
| F4 治理与打磨 | 审计/导出、模型与配额、安全与权限、kill switch、无障碍/性能/视觉验证 | M5/M6 |

**前端验收标准：**

- 关键发布/回滚/插件/审批/重放流程均有确认、影响面提示、错误处理和审计入口；
- 所有权限动作以后端为准，前端无越权入口；
- 运行/负载页有真实数据源、加载/空/错误/断线状态，不伪造静态数据；
- OpenAPI 生成的客户端类型检查通过；核心 E2E 在 mock/预发环境通过；
- 浏览器无 secret/token 明文，无未净化 HTML 注入。

---

## 11. 与后端接口/页面的映射摘要

| 页面 | 主要读取 | 主要写入 | 关键权限 |
|---|---|---|---|
| 总览 | `/runtime/overview`、`/runtime/stream` | — | 登录 |
| 应用与 Bot | `/app`、`/bot` | `/app`、`/bot`、`/secrets/{ref}` | `app:write`/`bot:write`/`security:manage` |
| Agent Studio | `/agents/*`、`/mcp-servers/*`、`/skills` | `/agents/*/versions`、`/validate`、`/test` | `agent:write`/`agent:test` |
| 配置发布 | `/config-releases` | `/config-releases`、`/canary`、`/activate`、`/rollback` | `release:*` |
| MCP | `/mcp-servers*` | `/mcp-servers*`、`/disable` | `plugin:*` |
| Skill | `/skills*` | `/skills/uploads`、`/skills`、`/scan`、`/approve` | `plugin:*` |
| Pi 插件 | `/plugins*` | `/plugins`、`/disable` | `plugin:*` |
| 会话/运行 | `/conversations*`、`/runs*`、`/runs/{id}/stream` | `/runs/{id}/cancel`、`/retry` | `run:*` |
| 审批 | `/approvals*` | `/approvals/{id}/decision` | `approval:*` |
| 运行状态与负载 | `/runtime/*`、`/runtime/stream` | `/ops/switches`（跳转安全页） | `ops:read`/`ops:switch` |
| DLQ | `/dlq*` | `/dlq/{id}/replay` | `ops:dlq:replay` |
| 审计 | `/audit-logs`、`/audit-exports` | `/audit-exports` | `audit:read`/`audit:export` |
| 模型与配额 | `/model-routes`、`/quotas` | 对应写接口 | `model:*`/`quota:write` |
| 安全与权限 | `/admin-users`、`/roles`、`/role-bindings`、`/deployment` | `/role-bindings`、`/secrets/{ref}`、`/ops/switches` | `security:manage` |

> 所有路径、字段、错误码以 `packages/contracts` 生成的 OpenAPI 为最终实现契约；本文中的请求/响应字段为设计基线。若后端 API 调整，前端生成客户端与页面测试必须同步更新。
