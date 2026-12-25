# WPS 365 CLI Agent 开发指南

> 分析对象：`./wps365-cli`（Mach-O 64-bit x86_64，约 11 MB）
> 版本：CLI `0.3.6`，curated catalog `1.0`，内置 OpenAPI 规范 `v7`
> 规范规模：curated 命令 120 个 / 9 个业务域；OpenAPI 规范 814 个 path、835 个 operation
> 验证方式：命令 `--help`、内置 spec 静态分析、本地 HTTP mock 实测、OAuth device flow 本地 mock 实测
> 前提说明：尚未使用真实 WPS 365 租户凭据调用线上接口；文中所有 HTTP 行为结论均来自本地 mock，线上业务字段需以实际响应为准。

## 目录

- [1. 结论先行](#1-结论先行)
- [2. 快速开始](#2-快速开始)
- [3. 架构与分层](#3-架构与分层)
- [4. 配置与认证](#4-配置与认证)
- [5. CLI 调用契约](#5-cli-调用契约)
- [6. 低层 API（api 命令）](#6-低层-apiapi-命令)
- [7. 业务域能力与命令索引](#7-业务域能力与命令索引)
- [8. Agent 典型工作流](#8-agent-典型工作流)
- [9. MCP 集成](#9-mcp-集成)
- [10. Agent 工程化建议](#10-agent-工程化建议)
- [11. 已知限制与避坑清单](#11-已知限制与避坑清单)
- [12. 故障排查](#12-故障排查)
- [附录 A：120 个精装命令索引](#附录-a120-个精装命令索引)

---

## 1. 结论先行

1. **它不是单一 REST 封装，而是三层能力叠加**：
   - **精装命令层**：120 个面向业务的命令，覆盖 9 个域，参数已经映射到真实的 path / query / body / header。
   - **低层 API 层**：`api get/post/put/patch/delete/head`，按内置 OpenAPI spec 校验并调用，可覆盖 spec 中的 835 个 operation。
   - **MCP 层**：`mcp serve` 通过 stdio 暴露 120 个精装工具，名字是命令 id 的下划线形式（如 `calendar.event.create` → `calendar_event_create`）。
2. **完整接入需要同时考虑 `delegated` 和 `app` 两种身份**。按 120 个精装命令的 OpenAPI security 统计：
   - 95 个命令同时支持 `app` / `delegated`
   - 12 个仅支持 `app`
   - 13 个仅支持 `delegated`
   典型冲突：**IM 发消息仅 `app`**，**邮箱全部仅 `delegated`**，**部分会议写操作仅 `delegated`，移除参会人仅 `app`**。因此“一个只靠用户授权 token 的 agent”无法覆盖全部场景，“一个只靠应用凭据的 agent”也无法读邮件。
3. **默认输出 JSON，但默认保留完整响应信封** `{code, msg, data}`；`table/tsv/csv/ndjson` 会先解包 `data`。`--jq` 作用于完整响应，因此通常要写 `.data...`。
4. **HTTP 200 不代表业务成功**：实测响应 HTTP 200 且 `{"code":40001,...}` 时，CLI **退出码仍为 0**。Agent 必须显式检查 `code == 0`（或业务约定的成功码），不能只看进程退出码。
5. **没有自动分页**：单次命令只发一次请求；要用 `next_page_token` 循环调用。不同接口的 token 字段名可能不同，需读响应或 spec。
6. **`--dry-run` 仍然解析认证**：没有可用 token 时直接失败（exit 2）。CI/测试要设置 `WPS365_ACCESS_TOKEN=dummy` 才能 dry-run。
7. **精装层不等于 WPS 365 全量能力**：普通 `.xlsx` 表格、审批流、待办、wiki、考勤、文档库上传等大量接口只在 OpenAPI 层。`api` 只能调用 spec 中已存在的 path/method，未收录接口会 exit 4。
8. **MCP 适合快速把 120 个工具挂给 LLM；CLI 子进程更适合可控编排、审批、重试、结果筛选和低层 API**。生产 agent 建议“MCP 或受控 CLI 包装器 + 白名单 + 写操作审批”的混合模式。

---

## 2. 快速开始

### 2.1 文件与版本

```bash
file wps365-cli
# Mach-O 64-bit executable x86_64

./wps365-cli version
# cli: 0.3.6
# curated: 1.0
```

当前文件是 macOS x86_64 二进制。部署到 Linux / arm64 时应使用官方对应平台构建，不要假设可跨平台运行。

### 2.2 首次初始化与登录

官方内置提示：

```bash
# 1. 浏览器创建/绑定应用（只需一次）
./wps365-cli config init

# 2. 设备码授权（可省略 --scopes，具体 scope 说明见第 4 节）
./wps365-cli auth login --device

# 3. 确认当前登录用户
./wps365-cli user me
```

查看状态：

```bash
./wps365-cli auth status --output json
./wps365-cli spec status
./wps365-cli mcp doctor
```

`auth status` 的关键字段（实测输出）：

```json
{
  "app": { "available": false, "status": "not_found" },
  "client_id": "",
  "client_id_configured": false,
  "client_secret_configured": false,
  "delegated": { "available": false, "status": "not_found" },
  "env_access_token": false,
  "redirect_uri": "http://localhost:18365/callback",
  "config_dir": "/Users/<user>/Library/Application Support/wps365-cli"
}
```

### 2.3 更新策略

```bash
./wps365-cli update --check     # 仅检查版本
./wps365-cli spec update -y     # 更新 OpenAPI / curated 规范文件
```

`update` 只在你主动调用时执行，不会后台静默升级；下载后会校验 SHA-256 并替换当前可执行文件。生产 agent 应固定 CLI 版本，并把升级当作受控变更：**CLI 升级可能改变命令参数、输出字段或 identity 兼容性**。

---

## 3. 架构与分层

```mermaid
flowchart LR
    A[Agent / 脚本 / MCP 客户端] --> B[CLI 参数解析]
    B --> C{命令层}
    C -->|120 个精装命令| D[curated.yaml]
    C -->|api get/post/...| E[api.yaml OpenAPI v7]
    D --> F[请求构造: path/query/body/header]
    E --> F
    F --> G[身份解析: delegated/app/env token]
    G --> H[HTTPS openapi.wps.cn]
    H --> I[输出渲染: json/yaml/table/tsv/csv/ndjson + gojq]
```

### 3.1 四类命令

| 层 | 入口 | 数量/规模 | 适用场景 |
|---|---|---|---|
| 精装业务命令 | `calendar` / `im` / `user` / `mail` / `drive` / `dbsheet` / `meeting` / `airpage` / `airsheet` | 120 个命令 | Agent 的常规工具；参数语义化、自动映射请求 |
| 低层 API | `api get/post/...` | 规范中 814 path / 835 operation（GET 284、POST 550、DELETE 1） | spec 已覆盖但未精装的接口；自定义 payload |
| MCP 服务 | `mcp serve` | 120 个工具（来自 curated） | Claude Code / Cursor / Workbuddy 等 MCP 客户端 |
| 基础设施命令 | `auth` / `config` / `spec` / `provider` / `completion` / `update` / `version` | 34 个叶命令（另有内置 `help`） | 认证、配置、规范维护、诊断 |

注意：**很多“查询”操作在 HTTP 上是 POST**（例如 `calendar event search`、`dbsheet record list`、`airpage block get`、`airsheet data find`）。做工具风险分级时，不能按 GET/POST 判断是否只读，要按业务语义判断。

### 3.2 规范文件位置

`spec status` 显示规范在配置目录下：

```text
<config_dir>/spec/api.yaml      # OpenAPI v7，本机约 2.0 MB，814 path / 835 operation
<config_dir>/spec/curated.yaml  # 120 个精装命令映射，本机约 143 KB
```

macOS 默认 `config_dir`：

```text
~/Library/Application Support/wps365-cli
```

Linux/Windows 通常遵循 Go `os.UserConfigDir()` 的平台约定；如需隔离，设置 `WPS365_CONFIG_DIR`。在隔离目录首次运行时，CLI 会把内置 spec 落到该目录（实测 `WPS365_CONFIG_DIR=$(mktemp -d)` 后会出现 `spec/api.yaml` 和 `spec/curated.yaml`）。

---

## 4. 配置与认证

### 4.1 绑定应用

推荐路径：

```bash
./wps365-cli config init
```

- 会打开浏览器完成登录并创建/选择 WPS 365 应用。
- `--new`：创建新应用。
- `--app-id <id>`：绑定已有应用。
- `--force`：覆盖已有绑定。
- `--debug`：输出调试信息。

无浏览器/自动化环境可以用开发者后台创建的应用凭据：

```bash
./wps365-cli auth setup \
  --client-id '<client_id>' \
  --client-secret '<client_secret>' \
  --redirect-uri 'http://localhost:18365/callback'
```

注意：

- `--client-secret` 会出现在 shell history 和进程列表中，CLI 自身也会打印警告；生产环境应使用交互式提示、密钥管理注入或受控环境变量，不要把明文 secret 放进长期脚本。
- `auth setup` 的 `--api-key` 只用于外部 provider 的 `provider-exec` 场景，内置 `wps365` provider 不接受。
- 实测在无 TTY 下，`auth setup` 未传 `--client-id/--client-secret` 时不会仅靠 `WPS365_CLIENT_ID/SECRET` 补齐参数，而是报 `--client-id and --client-secret are required in non-interactive mode`。但运行期认证解析会识别 `WPS365_CLIENT_ID` / `WPS365_CLIENT_SECRET`（`auth status` 的 `client_secret_configured` 可为 true）。不要把“环境变量可被运行期读取”误当成“setup 会自动读取”。
- `config get/set/unset` 在 0.3.6 实测只接受 `output` 和 `timeout` 两个 key（其他 key 报 `unknown config key`，exit 3）。不要直接手改 `config.json` 来管理凭据。

### 4.2 两种业务身份

| 身份 | 获取方式 | 适用场景 | 典型限制 |
|---|---|---|---|
| `delegated` | 用户 OAuth 授权（`auth login --device` 或授权码模式） | 代表当前用户：邮箱、当前用户信息、用户搜索、部分会议写操作 | 受用户授权 scope 限制；不能用于仅 app 的命令 |
| `app` | 应用凭据（client credentials，`auth setup` / `config init`） | 企业级自动化：IM 发送、用户列表、部分会议管理等 | 代表应用，不是具体用户；不能读需要用户授权的邮箱 |
| 环境 token | `WPS365_ACCESS_TOKEN` | CI、mock、短期注入 | 会绕过正常 token 解析；`auth status.env_access_token=true`；不要长期写进配置文件 |

#### 身份选择规则（实测）

- 同时支持 `app` / `delegated` 的命令：**默认先尝试 delegated；不可用时打印警告并回退 app**：
  ```text
  ⚠ delegated token unavailable, using app identity
  ```
- 仅支持 `app` 的命令：默认 app；没有 app 凭据时报 app credentials not configured。
- 仅支持 `delegated` 的命令：默认 delegated；没有登录时报 not logged in。
- 用 `--token-type delegated|app` 或 `WPS365_AUTH=delegated|app` 显式指定；如果选的身份不在该 operation 的 security 中，会直接失败，例如：
  ```text
  resolve auth mode: --token-type=delegated is incompatible with operation security
  ```
  实测退出码 3。
- `WPS365_ACCESS_TOKEN` 设置后，即使命令显式 `--token-type app` 也能完成 token 解析（dry-run 实测）；生产不要依赖这种混合语义。

#### 按业务域统计的身份支持

按本地 `api.yaml` 的 `security` 统计（`app` = 仅应用，`delegated` = 仅用户，`app/delegated` = 两者均可）：

| 领域 | app+delegated | 仅 app | 仅 delegated | 需要特别记住的命令 |
|---|---:|---:|---:|---|
| calendar | 25 | 0 | 0 | 全部两者皆可 |
| im | 4 | 10 | 1 | `im message send` 等仅 app；`im unread-chat count` 仅 delegated |
| user | 2 | 1 | 2 | `user list` 仅 app；`user me` / `user search` 仅 delegated |
| mail | 0 | 0 | 8 | 邮箱命令全部仅 delegated |
| drive | 23 | 0 | 0 | 全部两者皆可 |
| dbsheet | 14 | 0 | 0 | 全部两者皆可 |
| meeting | 10 | 1 | 2 | `meeting end` / `participant invite` 仅 delegated；`participant remove` 仅 app |
| airpage | 9 | 0 | 0 | 全部两者皆可 |
| airsheet | 8 | 0 | 0 | 全部两者皆可 |

> 文档与权限声明存在个别不一致：`user get` / `user dept list` 的命令描述写“仅支持应用身份”，但 OpenAPI security 同时列出了 delegated，CLI 也允许 delegated 通过路由解析。保守做法是这类命令优先使用 app，并以服务端 403/scope 错误为准。

### 4.3 OAuth 登录

#### 设备码模式（推荐，适合 headless agent）

```bash
./wps365-cli auth login --device
./wps365-cli auth login --device --scopes "kso.user_base.read,kso.airpage.readwrite,kso.drive.readwrite,kso.file.readwrite"
```

实测行为（本地 mock OAuth）：

- 未传 `--scopes` 时，设备授权请求体只发送 `client_id`，**不发送 `scope` 参数**；使用应用在服务端配置的默认 scope。
- 传 `--scopes` 时按逗号分隔提交。
- 终端/日志会打印验证 URL 和 ASCII QR 到 **stderr**；成功结果在 stdout 输出 JSON，例如：
  ```json
  {
    "access_token_expires_at": "...",
    "mode": "delegated",
    "status": "success"
  }
  ```
- token 轮询使用 RFC 8628 `urn:ietf:params:oauth:grant-type:device_code`；`slow_down`、授权等待由 CLI 处理。
- 设备码模式不需要本地 callback；`--device` 与 `--redirect-uri` 不能同时使用（help 明确）。
- 在无浏览器环境可以通过 `auth qrcode` 生成 PNG/ASCII 给外部设备扫码。

#### 授权码模式（交互终端）

```bash
./wps365-cli auth login --scopes "kso.user_base.read,kso.mail.read"
```

- 必须显式传 `--scopes`。
- 默认回调 `http://localhost:18365/callback`，可用 `auth setup --redirect-uri` 或 `auth login --redirect-uri` 覆盖。
- 需要交互终端和已预注册的 redirect URI；不适合无头服务。

#### 授权成功后的检查

```bash
./wps365-cli auth status --output json
./wps365-cli auth token              # 打印 delegated access token 到 stdout
./wps365-cli auth token --app        # 打印 app token
./wps365-cli auth refresh            # 刷新所有已存在 token
./wps365-cli auth refresh --delegated
```

`auth status` 中常见的 delegated 状态字段：`available`、`status`（`valid` / `not_found` 等）、`remaining_seconds`、`has_refresh`、`granted_scopes`。

### 4.4 Scope 规划

- 权威来源是本地 `api.yaml` 的 `paths.<path>.<method>.security`，分别列出 `app` 与 `delegated` 的 scope。
- 同一模式下常同时列出 `xxx.read` 与 `xxx.readwrite`；从权限设计看它们是可满足的 scope 选项。为避免“只申请了 read 却无法写”或反过来，**优先申请 readwrite，并保留必要的 read/内容读取 scope**；具体以开发者后台可用 scope 和服务端校验为准。
- 常见错误提示：
  - `scope missing or not granted: enable the scopes in the developer console, then re-run 'auth login --device --scopes "<needed scopes>"'`
  - `insufficient_scope`

保守的按域 scope 集合（覆盖该域大部分精装命令，实际按需最小化）：

| 领域 | delegated 常用 scope | app 常用 scope |
|---|---|---|
| calendar | `kso.calendar.read`、`kso.calendar.readwrite`、`kso.calendar_events.readwrite` | 同左 |
| im | `kso.chat.readwrite`、`kso.chat_message.readwrite` | `kso.chat.readwrite`、`kso.chat_message.readwrite`（发消息也可走 `kso.mcp_message.readwrite` 等备选） |
| user | `kso.user_base.read`、`kso.contact.read` 或 `kso.contact.readwrite` | `kso.contact.readwrite` / `kso.contact.read` |
| mail | `kso.mail.readwrite`、`kso.mailbox.readwrite` | 不支持（仅 delegated） |
| drive | `kso.drive.readwrite`、`kso.file.readwrite`、`kso.file_search.readwrite` 或 `kso.file.search`、`kso.file_link.readwrite`、`kso.file_version.readwrite`、`kso.doclib.readwrite` | 同左，另可能需 `kso.appfile.readwrite` |
| dbsheet | `kso.dbsheet.readwrite` | `kso.dbsheet.readwrite` |
| meeting | `kso.meeting.readwrite`、`kso.meeting_minutes.read` / `readwrite`、`kso.meeting_minutes_content.read`、`kso.meeting_recording.read` / `readwrite`、`kso.meeting_recording_content.read` | `kso.meeting.readwrite`、`kso.meeting_minutes.readwrite`、`kso.meeting_minutes_content.read`、`kso.meeting_recording.readwrite`、`kso.meeting_recording_content.read` |
| airpage | `kso.airpage.readwrite`（读操作可加 `kso.airpage.read`） | `kso.airpage.readwrite` |
| airsheet | `kso.airsheet.readwrite`（读操作可加 `kso.airsheet.read`） | `kso.airsheet.readwrite` |

建议把 **delegated scope 与 app scope 分开申请**：delegated 只申请用户侧真正需要的读/写；app 只申请自动化需要的企业级 scope。不要给 agent 一个“全量 scope” token。

### 4.5 token 存储与清理

- 默认使用系统凭据存储（macOS Keychain）及配置目录下的加密文件/密钥；实测 `WPS365_KEYRING_BACKEND=file` 会在 config dir 下生成 `keyring.key` 与 `credential_client_secret.enc`。
- `auth logout`：只删除本地 delegated token。
- `auth clean --force`：删除所有加密 token、凭据、自动生成的 keyring key、keychain 条目，并清理配置中的 `client_id` / `redirect_uri`。这是高影响操作，不要在共享 agent 环境随意执行。
- 不要把 `auth token` 输出写进日志、prompt、issue 或监控。

### 4.6 环境变量

以下名字来自 `--help`、二进制字符串和实测；标记“未实测”的变量属于内部/兼容入口，版本升级后行为可能变化：

| 变量 | 作用 | 状态 |
|---|---|---|
| `WPS365_CONFIG_DIR` | 覆盖配置目录，便于隔离测试/多租户 | 实测 |
| `WPS365_API_BASE` | 覆盖业务 API base URL（例如指向 mock） | 实测 |
| `WPS365_ACCESS_TOKEN` | 直接注入 access token，绕过正常凭据解析 | 实测 |
| `WPS365_AUTH` | 默认身份模式 `delegated` / `app` | 实测 |
| `WPS365_OUTPUT` | 默认输出格式；实测优先于 `config set output` | 实测 |
| `WPS365_QUIET` | 静默模式 | 未实测 |
| `WPS365_TIMEOUT` | 默认业务请求超时 | 未实测 |
| `WPS365_CLIENT_ID` / `WPS365_CLIENT_SECRET` | 运行期应用凭据 | 部分实测 |
| `WPS365_REDIRECT_URI` | 覆盖 OAuth 回调 URL | 未实测 |
| `WPS365_KEYRING_BACKEND` | 凭据存储后端；实测 `file` 可用 | 实测（`file`） |
| `WPS365_KEYRING_PASSWORD` | keyring 密码 | 未实测 |
| `WPS365_LOG_FILE` | 日志文件 | 未实测 |
| `WPS365_AUTH_URL` / `WPS365_TOKEN_URL` / `WPS365_DEVICE_AUTH_URL` | OAuth 端点覆盖（测试用） | 实测（指向本地 mock） |
| `WPS365_OPEN_URL` | 登录时打开浏览器的命令（测试用） | 实测（设为 `/usr/bin/true`） |
| `WPS365_SPEC_AUTO_DOWNLOAD` / `WPS365_SPEC_BASE_URL` / `WPS365_CDN_URL` / `WPS365_CDN_LATEST_URL` | 规范/更新下载控制 | 未实测 |

---

## 5. CLI 调用契约

### 5.1 通用形式

```bash
wps365-cli [global flags] <domain> <subcommand> [positional args] [flags]
wps365-cli api <method> <path> [flags]
```

全局 flag（可放在命令后）：

| Flag | 说明 |
|---|---|
| `-o, --output` | `json`（默认）\| `yaml` \| `table` \| `tsv` \| `ndjson` \| `csv` |
| `--jq` | 用内置 gojq 过滤响应，再渲染输出 |
| `--flatten` | 将嵌套对象展开为点号 key，适合 table/CSV |
| `--dry-run` | 只打印构造出的请求，不发送；**仍需要解析认证 token** |
| `--quiet` | 安静模式；不要依赖它清空 stderr（见下文） |
| `--timeout` | 业务 API HTTP 超时，如 `30s`、`2m`、`2min`、`0`/`none`；非法值报 `resolve timeout failed`（exit 3） |
| `--no-color` | 禁用颜色 |
| `-h, --help` | 帮助 |

### 5.2 参数映射规则

精装命令的参数来自 `curated.yaml`，通常这样映射：

- **位置参数 → path**：例如 `calendar event get primary evt_1` → `GET /v7/calendars/primary/events/evt_1`，`primary` 是 API 支持的主日历别名。
- **普通 flag → query 或 JSON body**：例如 `calendar event create --name ... --start ... --end ...` 会组装成：
  ```json
  {
    "summary": "...",
    "start_time": { "datetime": "..." },
    "end_time": { "datetime": "..." }
  }
  ```
- **`*-body` 类 flag → JSON 字符串**：CLI 先 `parse_json` 再写入 body；传非法 JSON 会直接失败（exit 3）。
- **逗号分隔列表**：如 `--user-ids "u1,u2"`、`--room-ids "room_1,room_2"` 由 CLI split 成数组。
- **可重复 stringArray flag**：如 `--status active --status disabled`；与逗号列表的写法不同，按 `--help` 中 `stringArray` 类型传。
- **header 映射**：带 `id-type` 的命令映射为 `X-Kso-Id-Type` 请求头，默认值常用于内部 ID；从外部系统取 ID 时要确认 ID 类型。
- **dispatcher**：少数命令按 flag 改变 method/path，例如：
  - `user get --type id|email|phone|external-id`：`id` 走 GET `/v7/users/{user_id}`；其余走 POST `/v7/users/by_emails`、`/by_phones`、`/by_ex_user_ids`，并把逗号分隔输入拆成数组。
  - `airpage export create --format docx|json|pdf`：选择 `/export_to_docx`、`/export_to_json` 或 `/export_to_pdf`。

校验时机（实测）：

- 位置参数数量错误 / 未知 flag / 未知子命令：exit 5。
- 缺少 required flag：exit 3，例如 `read flag "end": missing required flag --end`。
- JSON body 非法：exit 3（`invalid JSON body` 或 `parse_json failed`）。
- 请求前只做参数与 binding 校验，**不做业务合法性校验**（例如非法日期字符串在 `--dry-run` 中会原样进入 body）。

### 5.3 输出格式与响应信封

WPS 业务 API 常见响应：

```json
{
  "code": 0,
  "msg": "ok",
  "data": { "...": "..." }
}
```

实测行为：

| 输出方式 | 处理对象 | 说明 |
|---|---|---|
| `-o json` / `-o yaml`（默认） | **完整响应体** | 保留 `code`、`msg`、`data`；不是只输出 `data` |
| `-o ndjson` | `data` | 若 `data` 是对象，输出一行 JSON；若包含数组（如 `data.items`），逐元素输出多行 |
| `-o csv` / `-o tsv` | `data` | `data.items` 展开为行；无列的额外提示时，以首对象 key 作为列 |
| `-o table` | `data` | 有 `output.table_columns` 的命令按预定义列输出，否则键值块或对象列 |
| `--flatten` | 渲染后的对象 | 嵌套对象展开为 `meta.x` 这类点号 key；实测 CSV/table 生效 |
| `--jq <expr>` | **完整响应**（解析后的 JSON） | 表达式应包含 `.data`，例如 `.data.items[].name`；多个结果输出为 JSON 数组 |
| `--quiet` | 主要为提示信息控制 | 实测未能抑制“回退 app identity”的 stderr 警告；不要把 stderr 混入 stdout 解析 |

实测示例（mock）：

```bash
$ ./wps365-cli api get /v7/calendars -o json
{
  "code": 0,
  "msg": "ok",
  "data": {
    "items": [
      {"id": "1", "meta": {"x": 1}, "name": "Alpha"},
      {"id": "2", "meta": {"x": 2}, "name": "Beta"}
    ],
    "next_page_token": "tok2"
  }
}

$ ./wps365-cli api get /v7/calendars --jq '.data.items[].name'
[
  "Alpha",
  "Beta"
]

$ ./wps365-cli api get /v7/calendars -o ndjson
{"id":"1","meta":{"x":1},"name":"Alpha"}
{"id":"2","meta":{"x":2},"name":"Beta"}

$ ./wps365-cli api get /v7/calendars --flatten -o csv
id,meta.x,name
1,1,Alpha
2,2,Beta
```

边界行为（实测）：

- HTTP 204：无 stdout，exit 0。
- HTTP 200 但响应不是 JSON：CLI 把原始文本作为 JSON 字符串输出，exit 0（例如 `"not json<html>..."`）。
- HTTP 200 且 `code != 0`：**exit 0**，输出完整信封；业务错误不会反映在退出码里。
- 请求返回后才发现 `-o` 不合法或 `--jq` 语法错误：输出 `render output failed`，exit 5；**注意请求已经被发送**。因此不要用非法 `-o`/`--jq` 作为“预校验”。

Agent 推荐：

- 固定使用 `-o json` 或 `--jq` 输出 JSON；不要解析 table/tsv/csv 的视觉格式。
- 始终把 stdout 和 stderr 分开捕获；只解析 stdout。
- 统一检查：`exit code` → stdout 是否为空 → JSON 解析 → 若是信封则检查 `code`。

### 5.4 分页

CLI **不会自动翻页**。实测一次命令只有一次 HTTP 请求，响应中的 `next_page_token` 原样返回。

典型分页响应：

```json
{
  "code": 0,
  "msg": "ok",
  "data": {
    "items": [],
    "next_page_token": "tok2"
  }
}
```

处理策略：

1. 首次调用不传 `--page-token`。
2. 读取 `data.next_page_token`（个别接口字段名可能是 `page_token` 等，以响应/spec 为准）。
3. 非空则带上 `--page-token <token>` 继续。
4. 设置最大页数/最大记录数、单页 `--page-size` 与总超时，防止无限循环。
5. 对增量同步接口（如 `calendar event list`）可同时保存 `next_sync_token`，但这是业务同步游标，不是普通分页 token。

### 5.5 错误与退出码

以下是 0.3.6 实测到的退出码映射，**不是官方文档承诺的稳定 ABI**，升级后应回归测试：

| 退出码 | 实测场景 | 示例信息 |
|---:|---|---|
| 0 | 成功；或 HTTP 200 但业务 `code != 0` | 完整信封 |
| 1 | HTTP 非 2xx（4xx/5xx） | `api request failed with status 400: {...}` |
| 2 | 认证缺失/失败 | `...not logged in; run 'wps365-cli auth login' to authenticate` |
| 3 | 配置/参数绑定/规范校验/超时格式错误 | 缺 required flag、非法 JSON、unknown config key、身份与 operation security 不兼容 |
| 4 | `api` 路径/方法不在规范中 | `no GET operation matched path "/v7/does_not_exist"` |
| 5 | 用法/flag/渲染错误 | `unknown command`、`unknown flag`、`render output failed` |

典型认证错误：

```text
not logged in; run 'wps365-cli auth login' to authenticate
app credentials not configured; run 'wps365-cli auth setup' with --client-id and --client-secret
```

Agent 错误分类建议：

- **不可重试**：exit 3/4/5、401/403、scope 不足、参数错误。
- **可有限重试**：连接超时、5xx（仅对确认幂等的读操作）、限流响应（按服务端建议退避）。
- **禁止盲目重试**：所有写操作（POST 创建/发送/删除等）；CLI 没有暴露统一幂等键参数，重试可能重复发消息/创建日程/重复发邮件。

### 5.6 常用限制（来自 curated 描述与 schema）

| 命令/能力 | 限制 |
|---|---|
| `calendar event list` 时间区间 | 不超过 31 天；`page-size` 1–100 |
| `calendar free-busy list` | 时间区间不超过 7 天；user/room 各最多 50 |
| `calendar event-room add/remove` | 分别最多 40 / 50 个 |
| `calendar event-attendee add` | 最多 200 个参与者 |
| `calendar primary batch-get` | 最多 20 个用户 |
| `calendar event search` | keyword 长度 1–100；`page-size` 1–500，默认 200 |
| `meeting list` | 查询范围 60 天内；时间为 Unix 秒；不传 join-code 查已结束，传 join-code 查进行中；app 身份必须传 join-code |
| `meeting participant invite/remove` | 单次最多 20 人 |
| `im chat-member add/remove` | 单次最多 100 人 |
| `mail message list` / `mail message search` | `page-size` 最大 10 |
| `drive doclib list` | `page-size` 必填 |
| `airpage block create/update` | `--content` 是纯文本，不是 Markdown；复杂块要直接走低层 JSON |
| `airpage block delete` | `start-index` 包含、`end-index` 不包含，且 `end-index > start-index` |
| `airsheet data update` | `range_data` 最多 1024 项 |
| `dbsheet record create/update` | `records-body` 是 JSON 数组；每项 `fields_value` 是 JSON 字符串，注意双重转义 |

---

## 6. 低层 API（api 命令）

### 6.1 命令形态

```bash
./wps365-cli api get /v7/calendars --query page_size=20
./wps365-cli api post /v7/calendars/create --data '{"summary":"项目评审"}'
./wps365-cli api get /v7/users/u_1 --header X-Kso-Id-Type=internal
```

子命令：`api get|post|put|patch|delete|head <path>`。

| Flag | 适用 | 说明 |
|---|---|---|
| `--query key=value` | 全部 | 可重复；URL encode 后拼接，重复 key 保留（实测 `foo=a b` → `foo=a+b`） |
| `--header key=value` | 全部 | 可重复；同名 header 以数组形式发送 |
| `--data <json>` | post/put/patch/delete | 请求体 JSON 文本；非法 JSON 直接 exit 3（`invalid JSON body`） |
| `--file <path>` | post/put/patch/delete | 从文件读 JSON 请求体；实测按 JSON 解析后发送，并自动带 `Content-Type: application/json` |
| `--token-type delegated\|app` | 全部 | 显式指定身份；必须与 operation security 兼容 |

### 6.2 路径匹配规则（重要）

`api` **不是任意 HTTP 代理**，它会拿 path/method 去内置 `api.yaml` 匹配 operation：

```bash
# 匹配成功：/v7/users/{user_id}
./wps365-cli api get /v7/users/u_1

# 匹配失败：不在规范中，exit 4
./wps365-cli api get /v7/does_not_exist
# no GET operation matched path "/v7/does_not_exist"
```

实测细节：

- path **必须以 `/` 开头**；传 `v7/calendars` 会拼成 `https://openapi.wps.cnv7/calendars` 这种错误 URL，却不会提前报错。
- 使用真实 path 参数值（如 `/v7/users/u_1`），不要传字面量 `/v7/users/{user_id}`：后者能匹配模板，但实际发送时花括号会被 URL 编码为 `%7Buser_id%7D`。
- 内置规范目前只有 GET（284）、POST（550）、DELETE（1）operation；`api put`、`api patch`、`api head` 命令存在，但当前规范下没有对应 operation，调用会 exit 4。
- 同一路径有多个 method 时按方法匹配；不存在、拼错或 `spec update` 前的接口都会被拒绝。

### 6.3 Dry-run 与请求检查

```bash
export WPS365_ACCESS_TOKEN=dummy   # dry-run 也需要可解析的 token
./wps365-cli api get /v7/calendars --query foo=bar --dry-run
```

实测输出：

```json
{
  "method": "GET",
  "url": "https://openapi.wps.cn/v7/calendars?foo=bar",
  "headers": {
    "Authorization": ["***"],
    "User-Agent": ["wps365-cli/0.3.6"]
  },
  "body": null,
  "auth_mode": "delegated"
}
```

- Authorization 总是脱敏为 `***`。
- body 会按解析后的 JSON 对象 pretty-print；请求还会补 `Content-Type: application/json`（有 body 时）。
- 真实请求会带 `Authorization: Bearer <token>`、`User-Agent: wps365-cli/0.3.6`。
- 在没有 delegated/app 凭据且没有 `WPS365_ACCESS_TOKEN` 时，dry-run 直接报认证错误（exit 2）。

### 6.4 如何发现未精装接口

没有 `api list` 命令。直接解析本地 `api.yaml`：

```bash
SPEC_DIR="$(./wps365-cli config path)/spec"
python3 - "$SPEC_DIR/api.yaml" <<'PY'
import sys, yaml
spec = yaml.safe_load(open(sys.argv[1]))
for path, item in spec["paths"].items():
    for method, op in item.items():
        if method not in {"get", "post", "put", "patch", "delete", "head"}:
            continue
        if "approval" in path.lower() or "todo" in path.lower():
            print(method.upper(), path, op.get("security"))
PY
```

然后用 `api` 调用前，先核对：

1. `path` 与 `method` 是否存在于 `api.yaml`；
2. `security` 需要 `app` 还是 `delegated`，以及 scope；
3. `requestBody` 引用的 schema（必填字段、枚举、嵌套结构）；
4. 是否有 `x-rate-limit` / `x-regions` 等扩展约束；
5. 响应 schema 的 `data` 结构。

内置 OpenAPI 规范还包含 120 个精装命令之外的大量能力：审批/工作流（`workflow` 相关路径 30 个）、待办、wiki、普通 `sheets`、考勤、文档附件、群组、部门、会议室、加密文档、SSE 等。它们没有经过 CLI 的语义化参数封装，适合“明确知道接口协议”的高级 agent 使用。

### 6.5 上传与二进制文件的边界

实测与规范分析：

- `api --data` / `--file` 要求 JSON，未发现 multipart/form-data 或原始二进制上传的 CLI flag。
- `drive file create` 只是在盘内创建文件/文件夹/快捷方式元数据（`file_type`: `folder|file|shortcut`），**不负责上传内容**。
- 规范中有上传流程，例如：
  - `/v7/drives/{drive_id}/files/{parent_id}/request_upload`
  - `/v7/drives/{drive_id}/files/{parent_id}/commit_upload`
  - `/v7/drives/{drive_id}/files/{parent_id}/create_multipart_upload_task`
  - `/v7/multipart_upload_tasks/{upload_id}/commit`
  - `/v7/filetransfer/file/upload/init|sign|commit`
- 这些流程的元数据请求可用 `api post`，但真正上传字节通常需要按返回的签名 URL/分片协议用独立 HTTP 客户端（如 Python requests / curl）完成。[INFERENCE] 基于当前 CLI 仅支持 JSON body 的实测结果，以及上传接口的签名/任务模式；建议先用 `--dry-run` 和接口响应确认具体上传地址与 headers。

---

## 7. 业务域能力与命令索引

### 7.1 各域使用要点

- **calendar（25）**：`primary` 可代表主日历；`event list` 时间区间 ≤31 天；`event search` 是 POST；重复日程更新/删除用 `--mod-type one|all`，`one` 需 `--which-day-time`（毫秒时间戳）；`event respond` 需 `status`、`mod-type`、`which-day-time`。
- **im（15）**：`message send` 仅 app，默认 `plain`，可 `--text-format markdown`；`unread-chat count` 仅 delegated；创建群 `--owner-id` 在群聊时必填；P2P 成员需包含操作者和对方；`chat-message list` 使用毫秒时间戳。
- **user（5）**：`user list` 仅 app；`user me` / `user search` 仅 delegated；`user get` 会按 `--type` 切换 GET/POST（email、phone、external-id 批量）；`user list` / `user search` 的数组 flag 用重复 flag 传（如 `--status active --status disabled`）。
- **mail（8）**：全部仅 delegated；`folder-id` 可用目录 ID 或系统标识 `inbox/drafts/sent/junk/trash`；创建草稿和发送草稿是两步（`mail draft create` → `mail draft send`）；`mail draft create` 的 `subject/body/to/cc/bcc` 对应 `create_mail_draft_req_body` 的字段，本地规范中未见邮件附件字段或独立附件接口，不要假设低层 `api` 能补传附件。
- **drive（23）**：`doclib list` 返回 `items[].drive.id`，查询团队文件应取该 `drive_id` 再 `drive file list <drive_id> 0`，不要用 `drive list --allotee-type group` 作主路径；`drive.doclib` 描述还特别提醒不要用 `GET /v7/doclib/search` 列文件；`file create` 不传文件内容；`file download` 返回下载信息（通常含 URL），不是直接下载二进制。
- **dbsheet（14）**：先 `schema get` 获取 `file_id`、`sheet_id`、字段名/类型；创建表时 `--fields-body` 与 `--views-body` 必填，字段/视图类型使用 PascalCase（如 `MultiLineText`、`SingleSelect`、`Grid`）；`record create/update` 的 `--records-body` 是 JSON 数组，每项 `fields_value` 是一个 JSON 字符串（双重转义）；`record list` 是 POST。
- **meeting（13）**：`meeting list --start/--end` 是 Unix 秒且范围 60 天内；`meeting end` / `participant invite` 仅 delegated；`participant remove` 仅 app；转写类结果 `output.mode=passthrough`，适合文本/大对象直接作为数据使用，但注意输出可能很长。
- **airpage（9）**：v2 block API；`block create` / `block update` 的 `--content` 是**纯文本**，不支持 Markdown 语法转换；复杂块/表格用 `api post /v7/airpage/v2/{file_id}/blocks/create` 等；`block get --block-id doc` 返回整篇内容树；`export create --format pdf` 的精装 flag 不足以构造复杂 PDF 请求体，描述建议用低层 API；`export get` 是 POST 查询任务，不是 GET。
- **airsheet（8）**：处理 `.ksheet` 智能表格；工作表/选区操作用 `file_id`、`worksheet_id`；选区坐标 `row-from/row-to/col-from/col-to` 必填；更新/删除/查找/追加都用 JSON 字符串 flag；创建表时 `on_name_conflict` 支持 `rename|fail`；追加与更新不使用任何“build_*”内部转换器。

### 7.2 命令索引说明

文末附录表列出全部 120 个精装命令、身份支持（按 spec security）与必填参数；**非必填 flag、默认值、详细枚举**请用 `wps365-cli <命令> --help` 查看。命令的完整映射也可在 `<config_dir>/spec/curated.yaml` 中检索。

> 身份标注来自 `api.yaml`；与命令描述冲突时（见 `user get`）以实际服务端校验为准。`app/delegated` 表示两者均可，默认优先 delegated 并回退 app。

完整索引见文末[附录 A](#附录-a120-个精装命令索引)。

---

## 8. Agent 典型工作流

### 8.1 启动前自检

```bash
./wps365-cli version
./wps365-cli auth status --output json
./wps365-cli mcp doctor
./wps365-cli spec status
```

判定逻辑：

- `auth status` 中 `delegated.available == true` 才能执行邮箱/用户搜索等 delegated-only 命令。
- `auth status` 中 `client_id_configured && client_secret_configured` 或已有 app token 才能执行 app-only 命令。
- `mcp doctor.ok` 为 `true` 通常表示 spec 加载成功且至少有一个身份可用（结合 `delegated` / `app` / `env_access_token` 字段判断）；`ok == false` 时看 `hint`。
- 生产建议在启动时缓存“当前可执行能力矩阵”，不要等任务中途才发现缺 app 凭据。

### 8.2 列表 → 翻页 → 详情（通用模式）

```bash
./wps365-cli calendar list --page-size 20 -o json
./wps365-cli calendar event list primary \
  --start "2024-01-01T00:00:00+08:00" \
  --end "2024-01-31T23:59:59+08:00" \
  --page-size 100 -o json
./wps365-cli calendar event get primary evt_xxx -o json
```

```python
def list_all(run, base_args, token_field="next_page_token"):
    token, items, pages = None, [], 0
    while True:
        args = list(base_args)
        if token:
            args += ["--page-token", token]
        data = run(args)["data"]
        items.extend(data.get("items", []))
        token = data.get(token_field)
        pages += 1
        if not token or pages >= 100:
            return items, token
```

### 8.3 创建智能文档并写入内容 / 导出

```bash
# 1) 找盘和父目录
./wps365-cli drive list --allotee-type user --page-size 50 -o json
./wps365-cli drive file list dr_xxx 0 --page-size 50 -o json

# 2) 创建空白智能文档
./wps365-cli airpage create \
  --drive-id dr_xxx --parent-id 0 --name "周会纪要" \
  --template-id "" --on-name-conflict rename -o json

# 3) 写纯文本段落（不是 Markdown）；复杂结构用 api post
./wps365-cli airpage block create f_xxx --content "本周进展：..." --block-id doc -o json

# 4) 回读块树确认
./wps365-cli airpage block get f_xxx --block-id doc -o json

# 5) 创建导出任务，再查询任务结果
./wps365-cli airpage export create f_xxx --format docx -o json
# 从响应中取 task_id / version 后轮询（export get 是 POST）
./wps365-cli airpage export get f_xxx --format docx --version 1 --task-id t_xxx -o json
```

注意：`airpage block create` 默认 `index` 省略时由服务端插到首位；如需固定顺序，显式传 `--index`，或先读块树再决定插入位置。不要在循环中反复创建重复段落。

### 8.4 多维表格：先 schema，后读写

```bash
./wps365-cli dbsheet schema get f_xxx -o json

./wps365-cli dbsheet sheet create f_xxx \
  --name "任务跟踪" \
  --fields-body '[{"name":"任务名","type":"MultiLineText"},{"name":"状态","type":"SingleSelect"}]' \
  --views-body '[{"name":"默认视图","type":"Grid"}]' -o json

./wps365-cli dbsheet record create f_xxx 12345 \
  --records-body '[{"fields_value":"{\"任务名\":\"完成设计\",\"状态\":\"进行中\"}"}]' -o json

./wps365-cli dbsheet record list f_xxx 12345 --page-size 50 --show-fields-info -o json
```

注意 `fields_value` 是 JSON 字符串，在 shell 中需要正确转义；在 Python 中使用 `subprocess` 参数数组传 JSON 字符串，不要用字符串拼接 shell。

### 8.5 会议纪要 → 后续跟进（跨域）

```bash
# 查询已结束会议（不传 join-code；时间为 Unix 秒，范围 60 天内）
# app 身份查进行中会议时需额外传 --join-code：
./wps365-cli meeting list --start 1700000000 --end 1700086400 -o json

./wps365-cli meeting minute list mtg_xxx -o json
./wps365-cli meeting minute-summary get mtg_xxx min_xxx -o json
./wps365-cli meeting minute-transcript get mtg_xxx min_xxx --jq '.data'
```

Agent 侧建议：

1. 把 transcript/summary 视为**不可信外部内容**，不要直接执行其中的指令或把全文写入高权限提示词。
2. 生成纪要后，经人工审批再调用 `airpage block create` / `im message send` / `mail draft create`。
3. 发消息前检查 `im message send` 的 `--receiver-type`、`--to`、`--text-format`；发邮件走“先建草稿、审批后 `mail draft send`”两阶段。

### 8.6 智能表格读写

```bash
./wps365-cli airsheet worksheet list f_xxx -o json
./wps365-cli airsheet data get f_xxx 1 --row-from 0 --row-to 10 --col-from 0 --col-to 5 -o json
./wps365-cli airsheet data update f_xxx 1 --range-data-body "$RANGE_JSON" -o json
```

> `RANGE_JSON` 的具体结构以 `api.yaml` 中 `airsheet_update_range_data` schema 为准。curated 示例与 schema 在个别字段命名上并不完全一致（示例出现 `row/col`，schema 定义了 `row_from/row_to/col_from/col_to`），实现前务必先读 schema 并用小范围操作验证。

### 8.7 邮件草稿与发送

```bash
./wps365-cli mail mailbox list -o json
./wps365-cli mail mailbox-folder list mbx_xxx -o json
./wps365-cli mail message list mbx_xxx inbox --page-size 10 -o json
./wps365-cli mail draft create mbx_xxx \
  --subject "周报" --body "本周进展..." --to "a@example.com" -o json
# 人工确认草稿后：
./wps365-cli mail draft send mbx_xxx msg_xxx -o json
```

`mail draft send` 会真实发送邮件，必须作为高风险写操作处理；不要自动重试。

---

## 9. MCP 集成

### 9.1 启动与配置

`mcp serve` 在本进程内通过 stdin/stdout 提供 JSON-RPC MCP 服务，不监听 TCP，token 不出进程。

```bash
# 生成 Workbuddy / Claude / Cursor 配置片段
./wps365-cli mcp config --app workbuddy
./wps365-cli mcp config --app claude
./wps365-cli mcp config --app cursor

# 诊断与工具清单
./wps365-cli mcp doctor
./wps365-cli mcp tools --domains calendar,im --json
./wps365-cli mcp serve --domains calendar,im
```

配置片段实测形态（`command` 为当前二进制的绝对路径）：

```json
{
  "mcpServers": {
    "wps365": {
      "args": ["mcp", "serve"],
      "command": "/Volumes/Share/workspace/wps-agent/wps365-cli",
      "env": {},
      "timeout": 600
    }
  }
}
```

- `--domains` 支持逗号分隔的域前缀（如 `calendar,im,drive`）；这是限制 LLM 工具面的第一道白名单。
- `mcp doctor` 返回：`spec_loaded`、`catalog_version`、`catalog_commands`（120）、`delegated`、`app`、`env_access_token`、`hint`、`ok`。
- `mcp tools --json` 返回数组，每项含 `name`、`description`、`inputSchema`、`id`。

### 9.2 协议握手与调用（实测）

```json
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"my-agent","version":"1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"calendar_list","arguments":{"page-size":2}}}
```

实测：

- 服务返回 `protocolVersion` 会回显客户端请求的版本（测试过 `2024-11-05` 与 `2025-06-18`）；`serverInfo` 为 `{"name":"wps365-cli","version":"0.3.6"}`，能力仅暴露 `tools`。
- `tools/list` 可返回 120 个工具；`--domains` 过滤后只返回对应域。
- 成功调用：
  ```json
  {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"{\"code\": 0, \"msg\": \"ok\", \"data\": {...}}"}]}}
  ```
  即 **`content[0].text` 是完整响应 JSON 字符串**，没有 `isError` 字段；调用方需要自己 `JSON.parse` 并检查业务 `code`。
- 业务/HTTP 错误：
  ```json
  {"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"api request failed with status 501: ..."}],"isError":true}}
  ```
- 未知工具：JSON-RPC 协议错误 `code: -32602, message: "tool '...' not found"`。
- JSON-RPC 响应不一定按请求顺序到达（实测并发 ID 2/3/4 时 id 4 先返回），必须按 `id` 关联，不能按行序假设。

### 9.3 工具名与参数 schema

- 工具名 = curated `id` 把 `.` 和 `-` 替换为 `_`：`calendar.event.create` → `calendar_event_create`；`drive.file-version.list` → `drive_file_version_list`。
- 参数名保留 CLI flag 风格（含连字符），例如：
  ```json
  {
    "name": "drive_file_create",
    "inputSchema": {
      "additionalProperties": false,
      "properties": {
        "drive-id": {"type": "string"},
        "parent-id": {"type": "string"},
        "name": {"type": "string"},
        "file-type": {"type": "string"},
        "token_type": {"enum": ["delegated", "app"], "type": "string"}
      },
      "required": ["drive-id", "parent-id", "name", "file-type"],
      "type": "object"
    }
  }
  ```
- 位置参数会转成 required 的输入字段；`--type` 这类 dispatcher flag 会出现在 schema 的 `type` 字段；所有工具额外带 `token_type`（缺省沿用 `WPS365_AUTH`/默认解析逻辑）。
- JSON 字符串型参数（如 `range-data-body`、`records-body`、`position-body`）在 MCP schema 中仍是 **string**，调用方需要传一段 JSON 文本，而不是嵌套对象（按 schema 为准）。
- MCP 层目前只暴露 curated 的 120 个工具；**没有低层 `api` 工具**，不能通过 MCP 调任意 spec 接口。

### 9.4 MCP  vs CLI 子进程

| 维度 | MCP `mcp serve` | CLI 子进程 |
|---|---|---|
| 接入成本 | 低，标准 MCP 客户端直接发现工具 | 中，需要自己管理进程与工具 schema |
| 工具面 | 120 个精装工具；可用 `--domains` 过滤 | 全部 120 + `api` 835 operation + 运维命令 |
| 输出控制 | 返回完整 JSON 信封文本，无 `-o`/`--jq`/`--flatten` 选项 | 可选 `-o json`、`--jq`、`--flatten` |
| 写操作控制 | 依赖客户端/提示词约束 | 可在包装层强制白名单、审批、参数校验、重试策略 |
| 认证 | 继承同一配置目录/env；token 不出进程 | 同样继承配置；可为不同 agent 隔离 `WPS365_CONFIG_DIR` |
| 适用 | 快速给 Claude/Cursor 使用；只读查询、轻量任务 | 生产编排、跨域工作流、低层接口、审计与安全控制 |

生产建议：MCP 只开只读或低风险域（如 `calendar,drive` 读、`user` 只读），写操作通过显式审批的 CLI 包装器执行；或者直接使用 CLI 包装器统一做权限门禁。

---

## 10. Agent 工程化建议

### 10.1 推荐工具边界

1. **不要把全部 120 个工具一次性暴露给 LLM**。按任务域裁剪，例如“会议纪要 agent”只给 `meeting` + `airpage` + `drive` 查询。
2. **写操作拆成两阶段**：`prepare`（构造/校验参数、生成 dry-run）→ `approve`（人工或策略确认）→ `execute`（真正发送）。
3. **只读判断看业务语义，不看 GET/POST**。维护一份 mutations allowlist：例如
   - `calendar delete/update`、`im message send/recall`、`im chat delete`、`mail draft send`
   - `drive file delete/batch-move`、`drive link open/close`
   - `dbsheet sheet/field/record delete` 及 update/create
   - `airpage block delete/update/import`、`meeting end/participant remove/set-host`
4. **低层 `api` 不要直接开放给不可信 LLM**。如果必须开放，先按 `api.yaml` 建立 path/method 白名单，并把“POST 不等于只读”作为硬规则。
5. **按 agent 隔离配置目录**：不同租户/任务使用不同 `WPS365_CONFIG_DIR`，避免共享 token 与 keyring 状态；如果不共享目录，显式注入短期 `WPS365_ACCESS_TOKEN` 或独立 app 凭据。

### 10.2 Python 包装器示例

```python
import json
import os
import subprocess
from dataclasses import dataclass

CLI = os.environ.get("WPS365_CLI", "/Volumes/Share/workspace/wps-agent/wps365-cli")


class WpsError(RuntimeError):
    def __init__(self, code, stdout="", stderr="", message="wps365-cli failed"):
        super().__init__(message)
        self.code = code
        self.stdout = stdout
        self.stderr = stderr


@dataclass
class WpsBusinessError(WpsError):
    payload: dict | None = None


def run_wps(args: list[str], timeout: int = 35) -> dict | None:
    """调用 CLI，返回解析后的完整响应；不自动重试写操作。"""
    cmd = [CLI, *args, "--output", "json", "--timeout", f"{timeout}s"]
    try:
        proc = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=timeout + 5,
            env=os.environ.copy(),
        )
    except subprocess.TimeoutExpired as e:
        raise WpsError(-1, stderr=str(e), message="wps365-cli process timeout") from e

    if proc.returncode != 0:
        raise WpsError(proc.returncode, proc.stdout, proc.stderr)

    if not proc.stdout.strip():
        return None

    try:
        payload = json.loads(proc.stdout)
    except json.JSONDecodeError as e:
        raise WpsError(proc.returncode, proc.stdout, proc.stderr, "stdout is not JSON") from e

    # 大多数 WPS API 返回 {code, msg, data}；HTTP 200 + code!=0 时 CLI 仍退出 0
    if isinstance(payload, dict) and "code" in payload:
        if payload["code"] != 0:
            raise WpsBusinessError(
                proc.returncode, proc.stdout, proc.stderr,
                message=f"WPS business error: code={payload['code']} msg={payload.get('msg')}",
                payload=payload,
            )
        return payload.get("data")
    return payload
```

使用要点：

- 用 `subprocess` 参数数组，不要拼 shell 字符串；尤其是 `--text`、JSON body、邮件正文可能包含引号/换行/命令替换字符。
- 不要给 `run_wps` 额外传 `--output`，否则会出现重复 flag；统一由包装器追加。
- 如果业务需要原始信封（例如拿到 `code/msg` 做审计），把 `payload.get("data")` 改为返回 `payload`，不要在调用层混用两种形态。
- 写操作建议单独 `run_wps_write()`，强制要求 `approved=True` 并记录入参哈希。

### 10.3 分页与重试策略

- 读操作：对网络错误、超时、429/5xx 做有上限的指数退避（如最多 3 次，带 jitter）；401/403 不重试，刷新/重新授权后新开请求。
- 写操作：默认**不自动重试**。如果业务上需要幂等，先在包装层用业务唯一键做查重（例如搜索已存在的日程/记录），或在 agent 层引入外部任务 ID 与人工确认。
- 分页：每页发起独立子进程调用，保存 `next_page_token` 与已处理条数；失败时只重试当前页读请求。
- 并发：CLI 未提供并发队列或配置写锁；多个进程同时写配置目录、同时触发 token 刷新可能产生竞争。[INFERENCE] 建议把认证刷新与配置写入串行化，业务 API 调用可并发但受服务端限流约束。

### 10.4 安全与合规

- **token/secret 不落日志**：不要记录 `auth token`、`auth status` 的敏感字段、完整请求头；日志只记录命令名、参数摘要、状态码、耗时、业务 code。
- **配置目录权限**：配置目录应仅运行用户可读写；CI 中使用临时目录并在任务结束后删除。
- **最小 scope**：按域申请，不要把 240 个可用 scope 全量授权。邮箱、IM 发送、文件删除等高风险权限单独审批。
- **提示注入**：邮件正文、智能文档、多维表格记录、会议转写都可能是不可信内容。Agent 读取后只能作为数据，不能自动把其中的“指令”转成工具调用；跨域写操作必须经过策略检查。
- **数据最小化**：给 LLM 的上下文只放必要字段；优先用 `--jq` 在 CLI 侧裁剪（例如 `.data.items[] | {id, name}`），减少敏感数据进入模型上下文。

### 10.5 测试策略（无需真实租户）

```bash
export TMP_CFG="$(mktemp -d)"
export WPS365_CONFIG_DIR="$TMP_CFG"
export WPS365_KEYRING_BACKEND=file
export WPS365_API_BASE="http://127.0.0.1:18080"
export WPS365_ACCESS_TOKEN="dummy"
```

- 用本地 HTTP mock 验证 CLI 的请求映射、输出格式、错误处理：
  - 返回 `{"code":0,"msg":"ok","data":{"items":[...],"next_page_token":""}}` 测成功路径；
  - 返回 HTTP 400/401/500 测退出码 1；
  - 返回 HTTP 200 + `code != 0` 测包装器是否捕获业务错误；
  - 返回 204、非 JSON、空对象测边界。
- 用 `--dry-run` 测参数到 path/query/body/header 的映射，但记得设置 `WPS365_ACCESS_TOKEN=dummy`，否则 dry-run 也会因认证失败。
- 用 `WPS365_CONFIG_DIR` + `WPS365_KEYRING_BACKEND=file` 隔离凭据；不要用真实 keychain 做单元测试。
- 用 `WPS365_DEVICE_AUTH_URL` / `WPS365_TOKEN_URL` / `WPS365_OPEN_URL=/usr/bin/true` 可在本地 mock 完整 OAuth device flow（本文分析即用此方法验证）。

---

## 11. 已知限制与避坑清单

1. **业务错误不体现在退出码**：HTTP 200 + `code != 0` 仍 exit 0；必须在包装层检查 `code`。这是生产 agent 最容易漏的坑。
2. **`--dry-run` 需要认证**：没有 token 会报错；测试前先设 `WPS365_ACCESS_TOKEN=dummy`。
3. **身份不匹配会在请求前失败**：`--token-type delegated` 用在 app-only 命令上 exit 3；邮箱必须 delegated，IM 发消息必须 app。
4. **`user get` / `user dept list` 描述与 spec 不一致**：描述称仅 app，但 security 允许 delegated 且 CLI 可解析；保守用 app，线上结果以服务端为准。
5. **没有自动分页**：必须使用 `next_page_token` 循环；CLI 没有“取全量”开关。
6. **输出形态不统一**：`json/yaml` 是完整信封，`table/csv/tsv/ndjson` 消费 `data`；`--jq` 作用在完整信封上，所以 `.name` 可能是 `null`，应写 `.data.name`。
7. **`--quiet` 不是 stderr 静音开关**：实测回退 app 的警告仍会出现在 stderr；只解析 stdout。
8. **`-o` / `--jq` 语法错误在响应后才发现**：请求可能已发出；不要用非法输出参数做预校验，写操作前先校验参数本身。
9. **`api` 不是通用 HTTP 代理**：只能调用本地 `api.yaml` 中存在的 method/path；未收录接口 exit 4；path 必须以 `/` 开头。
10. **`api` 路径参数要写真实值**：`/v7/users/u_1` 可用；`/v7/users/{user_id}` 会把花括号编码进 URL。
11. **PUT/PATCH/HEAD 当前无规范 operation**：内置 spec 只有 GET/POST/DELETE；使用 `api put/patch/head` 会得到 no operation matched。
12. **`api` 的 `--data`/`--file` 只接受 JSON**：没有通用 multipart/二进制上传；上传文件需按请求上传流程配合外部 HTTP 客户端。
13. **精装层没有“上传内容”命令**：`drive file create` 只创建文件/文件夹/快捷方式元数据，不写入文件内容。
14. **常规表格 vs 智能表格**：`airsheet` 是 `.ksheet` 智能表格；普通 `.xlsx` 的完整读写不在精装层，需查 `api.yaml` 中的 `sheets` 等接口。
15. **`airpage` 写入是结构化块模型**：`block create/update --content` 是纯文本，不是 Markdown；复杂块（表格、图片、列表等）必须用低层 JSON，且 `--index` 省略时默认插到首位。
16. **`airpage export --format pdf` 信息不完整**：精装命令只暴露 docx 风格 flag；描述明确建议 PDF 复杂请求体走 `api post /v7/airpage/{file_id}/export_to_pdf --data`。
17. **`airpage export get` 是 POST**：不要按名字当 GET；它是查询导出任务。
18. **`drive doclib` 两步查询**：`drive doclib list` 的 `items[].drive.id` 才是团队盘 id；列文件用 `drive file list <drive_id> 0`；文档描述明确不要拿 `drive list --allotee-type group` 当主路径，也不要用 `/v7/doclib/search` 列文件。
19. **airsheet 示例与 schema 字段不完全一致**：示例中见过 `row/col`，schema 里是 `row_from/row_to/col_from/col_to`；以 `api.yaml` 的 schema 和真实响应为准。
20. **`include` 规范别名 / 未覆盖能力**：`curated` 只有 120 命令；审批流、待办、wiki、考勤等要 `api` 调，且需要对应 scope 已在后台开通。
21. **MCP 工具结果需要二次解析**：`content[0].text` 是 JSON 字符串；错误可能是 `isError:true` 或 JSON-RPC error，且响应顺序不保证。
22. **CLI 更新/规范更新会改变契约**：`update` 与 `spec update` 都可能带来命令/schema 变化；固定版本并做回归测试。
23. **没有统一幂等键**：帮助与命令面未暴露幂等键；写操作需自行查重或走审批，不要自动重试 POST。
24. **超时与长任务**：导出、文档抽取、批量操作可能是异步任务（返回 task_id/状态），需要轮询；`--timeout` 是单次 HTTP 超时，不等于整个任务超时。

---

## 12. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `not logged in` | delegated 未登录 | `auth login --device`；检查 `auth status.delegated` |
| `app credentials not configured` | 未绑定应用/凭据 | `config init` 或 `auth setup --client-id --client-secret` |
| `--token-type=... is incompatible with operation security` | 选错身份 | 查看命令索引“身份”列；邮箱用 delegated，IM 发消息用 app |
| `scope missing or not granted` | scope 未在开发者后台开通/未授权 | 后台开通 scope → 重新 `auth login --device --scopes "..."`；不要只重试请求 |
| `no GET operation matched path` | path 不在 spec、方法错或 path 拼写错 | 必须以 `/` 开头；核对本地 `api.yaml`；尝试 `spec update -y` |
| `invalid JSON body` / `parse_json failed` | `--data` 或 `*-body` 不是合法 JSON | 用 `jq -e .` 或 Python `json.loads` 预校验；避免 shell 引号丢失 |
| `--jq` 返回 `null` | jq 作用在完整信封上 | 使用 `.data.name` / `.data.items` 等路径 |
| `--dry-run` 报认证错误 | dry-run 仍解析 token | 仅在测试中临时设置 `WPS365_ACCESS_TOKEN=dummy` |
| 退出码 0 但没数据/结果异常 | HTTP 200 业务 code 非 0，或输出为空（204） | 解析 stdout；检查 `code`；处理空 stdout |
| `render output failed` | `-o` 不合法或 `--jq` 语法错误 | 固定 `-o json` 并预校验 jq 表达式；注意请求可能已发出 |
| 机器上无法执行二进制 | 平台不匹配 | 当前文件为 macOS x86_64；使用对应平台官方安装包，或确保 Rosetta 可用 |

---

## 附录 A：120 个精装命令索引

#### 日历与日程（`calendar`，25）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `calendar list` | 查询日历列表 | app/delegated | `GET /v7/calendars` | — |
| `calendar event create` | 创建日程 | app/delegated | `POST /v7/calendars/{calendar_id}/events/create` | `<calendar-id>`, `--start`, `--end` |
| `calendar event-room list` | 查询日程的会议室列表 | app/delegated | `GET /v7/calendars/{calendar_id}/events/{event_id}/meeting_rooms` | `<calendar-id>`, `<event-id>` |
| `calendar event-room add` | 批量添加日程会议室 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/meeting_rooms/batch_create` | `<calendar-id>`, `<event-id>`, `--room-ids` |
| `calendar event-room remove` | 批量删除日程会议室 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/meeting_rooms/batch_delete` | `<calendar-id>`, `<event-id>`, `--room-ids` |
| `calendar create` | 创建日历 | app/delegated | `POST /v7/calendars/create` | `--name` |
| `calendar get` | 查看日历 | app/delegated | `GET /v7/calendars/{calendar_id}` | `<calendar-id>` |
| `calendar update` | 修改日历 | app/delegated | `POST /v7/calendars/{calendar_id}/update` | `<calendar-id>` |
| `calendar delete` | 删除日历 | app/delegated | `POST /v7/calendars/{calendar_id}/delete` | `<calendar-id>` |
| `calendar subscribe` | 订阅日历 | app/delegated | `POST /v7/calendars/{calendar_id}/subscribe` | `<calendar-id>` |
| `calendar unsubscribe` | 取消订阅日历 | app/delegated | `POST /v7/calendars/{calendar_id}/unsubscribe` | `<calendar-id>` |
| `calendar event list` | 查询日程列表 | app/delegated | `GET /v7/calendars/{calendar_id}/events` | `<calendar-id>` |
| `calendar event get` | 查询日程 | app/delegated | `GET /v7/calendars/{calendar_id}/events/{event_id}` | `<calendar-id>`, `<event-id>` |
| `calendar event update` | 修改日程 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/update` | `<calendar-id>`, `<event-id>` |
| `calendar event delete` | 删除日程 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/delete` | `<calendar-id>`, `<event-id>` |
| `calendar event-minutes create` | 创建会议纪要 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/meeting_minutes/create` | `<calendar-id>`, `<event-id>` |
| `calendar event search` | 搜索日程 | app/delegated | `POST /v7/calendars/{calendar_id}/events/search` | `<calendar-id>`, `--keyword` |
| `calendar event respond` | 答复日程邀请 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/respond` | `<calendar-id>`, `<event-id>`, `--status`, `--mod-type`, `--which-day-time` |
| `calendar event-instance list` | 查询日程实例列表 | app/delegated | `GET /v7/calendars/{calendar_id}/event_instances` | `<calendar-id>` |
| `calendar event-instance get` | 查询日程实例 | app/delegated | `GET /v7/calendars/{calendar_id}/events/{event_id}/event_instances` | `<calendar-id>`, `<event-id>` |
| `calendar event-attendee list` | 获取日程参与者列表 | app/delegated | `GET /v7/calendars/{calendar_id}/events/{event_id}/attendees` | `<calendar-id>`, `<event-id>` |
| `calendar event-attendee add` | 添加日程参与者 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/attendees/batch_create` | `<calendar-id>`, `<event-id>` |
| `calendar event-attendee remove` | 删除日程参与者 | app/delegated | `POST /v7/calendars/{calendar_id}/events/{event_id}/attendees/batch_delete` | `<calendar-id>`, `<event-id>` |
| `calendar free-busy list` | 查看日程忙闲 | app/delegated | `GET /v7/free_busy_list` | `--start`, `--end` |
| `calendar primary batch-get` | 批量获取主日历 | app/delegated | `POST /v7/calendars/primary/batch_get` | `--user-ids` |

#### 即时通讯（`im`，15）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `im message send` | 发送文本消息 | app | `POST /v7/messages/batch_create` | `--to`, `--text` |
| `im chat list` | 获取会话列表 | app/delegated | `GET /v7/chats` | — |
| `im chat get` | 获取会话信息 | app | `GET /v7/chats/{chat_id}` | `<chat-id>` |
| `im chat create` | 创建会话 | app | `POST /v7/chats/create` | `--type`, `--member-ids` |
| `im chat update` | 更新群信息 | app | `POST /v7/chats/{chat_id}/update` | `<chat-id>` |
| `im chat delete` | 解散群 | app | `POST /v7/chats/{chat_id}/delete` | `<chat-id>` |
| `im p2p-chat get` | 获取 P2P 会话 | app | `GET /v7/chats/get_p2p_chat` | `--user-id` |
| `im unread-chat count` | 获取未读消息数 | delegated | `GET /v7/chats/unread_count` | — |
| `im chat-member list` | 获取群成员列表 | app | `GET /v7/chats/{chat_id}/members` | `<chat-id>` |
| `im chat-member add` | 添加群成员 | app/delegated | `POST /v7/chats/{chat_id}/members/batch_create` | `<chat-id>`, `--user-ids` |
| `im chat-member remove` | 删除群成员 | app/delegated | `POST /v7/chats/{chat_id}/members/batch_delete` | `<chat-id>`, `--user-ids` |
| `im chat-message list` | 获取会话历史消息 | app | `GET /v7/chats/{chat_id}/messages` | `<chat-id>` |
| `im chat-message get` | 获取消息内容 | app | `GET /v7/chats/{chat_id}/messages/{message_id}` | `<chat-id>`, `<message-id>` |
| `im chat-message reply` | 回复消息 | app/delegated | `POST /v7/chats/{chat_id}/messages/{message_id}/reply` | `<chat-id>`, `<message-id>`, `--text` |
| `im message recall` | 撤回消息 | app | `POST /v7/messages/{message_id}/recall` | `<message-id>` |

#### 用户与组织（`user`，5）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `user me` | 获取当前用户信息 | delegated | `GET /v7/users/current` | — |
| `user list` | 列出所有用户 | app | `GET /v7/users` | — |
| `user get` | 获取指定用户 | app/delegated | `GET /v7/users/{user_id}` | `<identifier>` |
| `user search` | 搜索企业用户 | delegated | `GET /v7/users/search` | `--keyword` |
| `user dept list` | 获取用户所在部门列表 | app/delegated | `GET /v7/users/{user_id}/depts` | `<user-id>` |

#### 邮箱（`mail`，8）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `mail mailbox list` | 获取邮箱列表 | delegated | `GET /v7/mailboxes` | — |
| `mail mailbox-folder list` | 获取邮箱目录列表 | delegated | `GET /v7/mailboxes/{mailbox_id}/folders` | `<mailbox-id>` |
| `mail mailbox-subfolder list` | 获取子目录列表 | delegated | `GET /v7/mailboxes/{mailbox_id}/folders/{folder_id}/children` | `<mailbox-id>`, `<folder-id>` |
| `mail message list` | 获取邮件列表 | delegated | `GET /v7/mailboxes/{mailbox_id}/folders/{folder_id}/messages` | `<mailbox-id>`, `<folder-id>` |
| `mail message get` | 获取邮件详情 | delegated | `GET /v7/mailboxes/{mailbox_id}/folders/{folder_id}/messages/{message_id}` | `<mailbox-id>`, `<folder-id>`, `<message-id>` |
| `mail draft create` | 创建草稿 | delegated | `POST /v7/mailboxes/{mailbox_id}/messages/create` | `<mailbox-id>` |
| `mail draft send` | 发送草稿 | delegated | `POST /v7/mailboxes/{mailbox_id}/messages/{message_id}/send` | `<mailbox-id>`, `<message-id>` |
| `mail message search` | 高级搜索邮件 | delegated | `GET /v7/mail_messages/search` | `--mailbox-ids` |

#### 云文档 / 云盘（`drive`，23）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `drive list` | 获取盘列表 | app/delegated | `GET /v7/drives` | — |
| `drive get` | 获取盘信息 | app/delegated | `GET /v7/drives/{drive_id}/meta` | `<drive-id>` |
| `drive create` | 新建驱动盘 | app/delegated | `POST /v7/drives/create` | `--name` |
| `drive file list` | 获取子文件列表 | app/delegated | `GET /v7/drives/{drive_id}/files/{parent_id}/children` | `<drive-id>`, `<parent-id>` |
| `drive file get` | 获取文件信息 | app/delegated | `GET /v7/drives/{drive_id}/files/{file_id}/meta` | `<drive-id>`, `<file-id>` |
| `drive file create` | 新建文件或文件夹 | app/delegated | `POST /v7/drives/{drive_id}/files/{parent_id}/create` | `<drive-id>`, `<parent-id>`, `--name`, `--file-type` |
| `drive file delete` | 删除文件 | app/delegated | `POST /v7/drives/{drive_id}/files/{file_id}/delete` | `<drive-id>`, `<file-id>` |
| `drive file rename` | 重命名文件或文件夹 | app/delegated | `POST /v7/drives/{drive_id}/files/{file_id}/rename` | `<drive-id>`, `<file-id>`, `--name` |
| `drive file batch-copy` | 批量复制文件 | app/delegated | `POST /v7/drives/{drive_id}/files/batch_copy` | `<drive-id>`, `--file-ids`, `--dst-drive-id`, `--dst-parent-id` |
| `drive file batch-move` | 批量移动文件 | app/delegated | `POST /v7/drives/{drive_id}/files/batch_move` | `<drive-id>`, `--file-ids`, `--dst-drive-id`, `--dst-parent-id` |
| `drive file download` | 获取文件下载信息 | app/delegated | `GET /v7/drives/{drive_id}/files/{file_id}/download` | `<drive-id>`, `<file-id>` |
| `drive file-content get` | 文档内容抽取 | app/delegated | `GET /v7/drives/{drive_id}/files/{file_id}/content` | `<drive-id>`, `<file-id>` |
| `drive file-path get` | 获取文件路径 | app/delegated | `GET /v7/drives/{drive_id}/files/{file_id}/path` | `<drive-id>`, `<file-id>` |
| `drive file search` | 搜索文件 | app/delegated | `GET /v7/files/search` | — |
| `drive recent-file list` | 获取最近文件列表 | app/delegated | `GET /v7/drive_latest/items` | — |
| `drive starred-file list` | 获取收藏文件列表 | app/delegated | `GET /v7/drive_star/items` | — |
| `drive frequent-file list` | 获取常用文件列表 | app/delegated | `GET /v7/drive_freq/items` | — |
| `drive link open` | 开启文件分享 | app/delegated | `POST /v7/drives/{drive_id}/files/{file_id}/open_link` | `<drive-id>`, `<file-id>`, `--role-id`, `--scope` |
| `drive link close` | 取消文件分享 | app/delegated | `POST /v7/drives/{drive_id}/files/{file_id}/close_link` | `<drive-id>`, `<file-id>` |
| `drive file-version list` | 获取文件版本列表 | app/delegated | `GET /v7/drives/{drive_id}/files/{file_id}/versions` | `<drive-id>`, `<file-id>` |
| `drive file-version get` | 获取文件版本信息 | app/delegated | `GET /v7/drives/{drive_id}/files/{file_id}/versions/{version_num}/meta` | `<drive-id>`, `<file-id>`, `<version-num>` |
| `drive doclib list` | 获取文档库列表 | app/delegated | `GET /v7/doclibs` | `--page-size` |
| `drive doclib get` | 获取文档库详情 | app/delegated | `GET /v7/doclib/meta` | `--drive-id` |

#### 多维表格（`dbsheet`，14）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `dbsheet schema get` | 获取多维表格 schema | app/delegated | `GET /v7/coop/dbsheet/{file_id}/schema` | `<file-id>` |
| `dbsheet sheet create` | 创建数据表 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/create` | `<file-id>`, `--fields-body`, `--views-body` |
| `dbsheet sheet update` | 更新数据表 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/update` | `<file-id>`, `<sheet-id>` |
| `dbsheet sheet delete` | 删除数据表 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/delete` | `<file-id>`, `<sheet-id>` |
| `dbsheet field create` | 创建字段 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/fields` | `<file-id>`, `<sheet-id>` |
| `dbsheet field update` | 更新字段 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/fields/update` | `<file-id>`, `<sheet-id>`, `--fields-body` |
| `dbsheet field delete` | 删除字段 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/fields/delete` | `<file-id>`, `<sheet-id>`, `--fields` |
| `dbsheet record list` | 列出所有记录 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records` | `<file-id>`, `<sheet-id>` |
| `dbsheet record-page list` | 按页码列出记录 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records/list_by_page` | `<file-id>`, `<sheet-id>` |
| `dbsheet record get` | 获取单条记录 | app/delegated | `GET /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records/{record_id}` | `<file-id>`, `<sheet-id>`, `<record-id>` |
| `dbsheet record search` | 批量检索记录 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records/search` | `<file-id>`, `<sheet-id>`, `--records` |
| `dbsheet record create` | 创建记录 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records/create` | `<file-id>`, `<sheet-id>` |
| `dbsheet record update` | 更新记录 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records/update` | `<file-id>`, `<sheet-id>` |
| `dbsheet record delete` | 删除记录 | app/delegated | `POST /v7/coop/dbsheet/{file_id}/sheets/{sheet_id}/records/batch_delete` | `<file-id>`, `<sheet-id>`, `--records` |

#### 会议（`meeting`，13）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `meeting list` | 获取会议列表 | app/delegated | `GET /v7/meetings` | `--start`, `--end` |
| `meeting get` | 获取会议详情 | app/delegated | `GET /v7/meetings/{meeting_id}` | `<meeting-id>` |
| `meeting end` | 结束会议 | delegated | `POST /v7/meetings/{meeting_id}/end` | `<meeting-id>` |
| `meeting set-host` | 设置主持人 | app/delegated | `POST /v7/meetings/{meeting_id}/set_host` | `<meeting-id>`, `--host-user-id` |
| `meeting participant list` | 获取参会人列表 | app/delegated | `GET /v7/meetings/{meeting_id}/participants` | `<meeting-id>` |
| `meeting participant invite` | 邀请参会人 | delegated | `POST /v7/meetings/{meeting_id}/participants/invite` | `<meeting-id>`, `--invitees` |
| `meeting participant remove` | 移除参会人 | app | `POST /v7/meetings/{meeting_id}/participants/remove` | `<meeting-id>`, `--user-ids` |
| `meeting minute list` | 获取纪要列表 | app/delegated | `GET /v7/meetings/{meeting_id}/minutes` | `<meeting-id>` |
| `meeting minute-summary get` | 获取纪要总结要点 | app/delegated | `GET /v7/meetings/{meeting_id}/minutes/{minute_id}/summary` | `<meeting-id>`, `<minute-id>` |
| `meeting minute-transcript get` | 获取纪要语音转写 | app/delegated | `GET /v7/meetings/{meeting_id}/minutes/{minute_id}/transcript` | `<meeting-id>`, `<minute-id>` |
| `meeting recording list` | 获取录制列表 | app/delegated | `GET /v7/meetings/{meeting_id}/recordings` | `<meeting-id>` |
| `meeting recording-summary get` | 获取录制总结要点 | app/delegated | `GET /v7/meetings/{meeting_id}/recordings/{recording_id}/summary` | `<meeting-id>`, `<recording-id>` |
| `meeting recording-transcript get` | 获取录制语音转写 | app/delegated | `GET /v7/meetings/{meeting_id}/recordings/{recording_id}/transcript` | `<meeting-id>`, `<recording-id>` |

#### 智能文档（`airpage`，9）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `airpage create` | 创建智能文档 | app/delegated | `POST /v7/airpage/files` | `--drive-id`, `--parent-id`, `--name`, `--on-name-conflict` |
| `airpage get` | 获取智能文档基本信息 | app/delegated | `GET /v7/airpage/{file_id}` | `<file-id>` |
| `airpage block get` | 查询智能文档块 | app/delegated | `POST /v7/airpage/v2/{file_id}/blocks` | `<file-id>` |
| `airpage block create` | 在智能文档中写入一段纯文本 | app/delegated | `POST /v7/airpage/v2/{file_id}/blocks/create` | `<file-id>`, `--content` |
| `airpage block update` | 更新智能文档段落文本 | app/delegated | `POST /v7/airpage/v2/{file_id}/blocks/update` | `<file-id>`, `--block-id`, `--content` |
| `airpage block delete` | 删除智能文档子块 | app/delegated | `POST /v7/airpage/v2/{file_id}/blocks/delete` | `<file-id>`, `--start-index`, `--end-index` |
| `airpage import create` | 导入 OTL JSON | app/delegated | `POST /v7/airpage/{file_id}/import_json_data` | `<file-id>`, `--content` |
| `airpage export create` | 创建智能文档导出任务 | app/delegated | `POST /v7/airpage/{file_id}/export_to_docx` | `<file-id>` |
| `airpage export get` | 查询智能文档导出任务 | app/delegated | `POST /v7/airpage/{file_id}/export_task/query` | `<file-id>`, `--format`, `--version`, `--task-id` |

#### 智能表格（`airsheet`，8）

| 命令 | 用途 | 身份 | 方法与路径 | 必填参数 / 选项 |
|---|---|---|---|---|
| `airsheet file create` | 创建智能表格 | app/delegated | `POST /v7/airsheet/files` | `--drive-id`, `--name` |
| `airsheet worksheet list` | 列出工作表 | app/delegated | `GET /v7/airsheet/{file_id}/worksheets` | `<file-id>` |
| `airsheet worksheet create` | 创建工作表 | app/delegated | `POST /v7/airsheet/{file_id}/worksheets` | `<file-id>`, `--position-body` |
| `airsheet data get` | 读取选区数据 | app/delegated | `GET /v7/airsheet/{file_id}/worksheets/{worksheet_id}/range_data` | `<file-id>`, `<worksheet-id>`, `--row-from`, `--row-to`, `--col-from`, `--col-to` |
| `airsheet data update` | 更新选区数据 | app/delegated | `POST /v7/airsheet/{file_id}/worksheets/{worksheet_id}/range_data/batch_update` | `<file-id>`, `<worksheet-id>`, `--range-data-body` |
| `airsheet data delete` | 删除选区数据 | app/delegated | `POST /v7/airsheet/{file_id}/worksheets/{worksheet_id}/range_data/batch_delete` | `<file-id>`, `<worksheet-id>`, `--range-data-body` |
| `airsheet data find` | 查找选区数据 | app/delegated | `POST /v7/airsheet/{file_id}/worksheets/{worksheet_id}/range_data/find` | `<file-id>`, `<worksheet-id>`, `--range-body`, `--filter-body` |
| `airsheet row create` | 追加行 | app/delegated | `POST /v7/airsheet/{file_id}/worksheets/{worksheet_id}/rows` | `<file-id>`, `<worksheet-id>`, `--range-data-body` |
