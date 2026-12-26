# Repository Guidelines

## Project Overview

`wps-agent-platform` is a pnpm monorepo containing a runnable enterprise WPS 365 Agent platform and the bundled `wps365-cli` artifact/docs. The platform is a **single deployment instance that manages multiple WPS apps and multiple Agents**; it intentionally has **no multi-tenancy**. WPS matches one application robot per app: each app has exactly one implicit bot row (`bots.app_ref` is unique), and there is no separate Bot CRUD. Apps are maintained through the console/API and persisted in PostgreSQL with per-app Vault secret references; environment variables are bootstrap defaults only. Each app's implicit bot binds a default Agent and has its own active/canary release pointer (`bot_deployment_state`).

Current implementation runs against real local middleware provisioned by `deploy/docker-compose.yml`:
- Backend: Fastify + TypeScript + PostgreSQL (`pg`), Kafka/Redpanda (`kafkajs`), Redis (`ioredis`), S3-compatible RustFS (`@aws-sdk/client-s3`), OpenBao/Vault KV v2, with Pi Agent Core (`@earendil-works/pi-agent-core` / `@earendil-works/pi-ai`).
- Frontend: React 19 + Vite + React Router + TanStack Query + ECharts.
- Tool execution uses real `wps365-cli mcp serve` stdio JSON-RPC; model inference uses an OpenAI-compatible gateway (`MODEL_BASE_URL` / `MODEL_API_KEY` / `MODEL_NAME`). OIDC remains the main production gap.
- Production target designs live in `docs/enterprise-wps-agent-platform-*.md`; `README.md` maps the running components to those designs.

Non-negotiable product constraints:
- **No tenancy model**: do not add `tenant_id`, tenant RLS, or tenant-scoped routing. Multiple apps share the instance, each with exactly one application robot; isolation is by `app_id` configuration, credentials, and per-app release state. Do not add hardcoded single-app checks (`apps.id = '1'`).
- **Write tools require human approval**; never auto-execute or auto-retry writes. Approval is bound to run/tool/arguments; validate status and `parameter_hash` on resume.
- **Inbound file messages are not dropped**: `messages` stores `attachments` JSON and inbound message `content` includes attachment summary/extracted text; cloud file extraction uses the app's Vault credentials.
- **Config releases are immutable**; a run pins `config_release_id`. Lifecycle: `CANDIDATE -> CANARY -> ACTIVE -> ARCHIVED`.
- **Never expose raw `wps365-cli api`** as an unrestricted model tool; use curated MCP tools with allowlists.
- **Never return/log plaintext secrets or tokens**; store fingerprints/secret references only.
- `WPS_ALLOW_UNSIGNED=true` and demo passwords are development-only. Production must use OIDC, KMS, signed callbacks, and `WPS_ALLOW_UNSIGNED=false`.

Bundled CLI facts: `./wps365-cli` is a macOS x86_64 prebuilt binary (CLI 0.3.6, curated catalog 1.0, OpenAPI v7) with curated commands, spec-gated `api`, and stdio MCP (`mcp serve`). The platform uses curated MCP tools only; see `docs/wps365-cli-agent-development.md`.

## Architecture & Data Flow

```text
WPS webhook (event / callback / bot)
  -> apps/server/src/routes/webhooks.ts
  -> signature/KSO-1/sha256 verification + decrypt/normalize
  -> ingestInboundEvent -> PostgreSQL inbound_events/outbox_events (+ RustFS raw archive)
  -> Outbox relay (Redis leader lock) -> Kafka
  -> wps.inbound.normalized consumer -> handleNormalizedEvent
  -> conversation/message/run -> agent.run.requested -> Kafka
  -> executeRun -> Pi Agent Core + OpenAI-compatible model gateway + wps365-cli MCP tools
  -> beforeToolCall policy/allowlist/approval
  -> approval_resume or final answer -> wps.outbound.commands -> Kafka
  -> wps365-cli im_message_send outbound + REST/SSE console updates
```

### Backend

- Entry `apps/server/src/index.ts`: `initSecrets()` (OpenBao/Vault) -> `initSchema()` (PostgreSQL) -> `initRedis()` -> `initStorage()` -> Fastify plugins/parsers -> register route modules -> `initRuntime()` -> `initKafka()` -> `startKafkaConsumer()` -> `startOutboxRelay()` -> `seedDatabase()` -> optional static `apps/web/dist` serving.
- Route modules in `apps/server/src/routes/`: each exports `register<Domain>Routes(app)` and is registered in `index.ts`.
- `routes/webhooks.ts`: unauthenticated `/webhooks/wps/{challenge,event,callback,bot}` plus per-app `/webhooks/wps/apps/:appId/{event,callback,bot}`. Resolves the app via route/body/signature match, uses that app's Vault `secret_ref` for HMAC verification and AES-256-CBC decryption, `encrypt_key_ref` for KSO-1, resolves the app's single implicit bot, and enqueues one normalized event shape.
- `app-service.ts`: app CRUD with automatic 1:1 implicit bot creation/update, Vault secret refs/fingerprints, lifecycle/config guards, connection checks, per-app CLI credential context, and WPS app-profile sync (startup, create, secret rotation, `test-connection`; updates `apps.name` and the implicit bot name when WPS reports a different name). Public `/api/v1/bots` CRUD was removed.
- `events.ts`: PostgreSQL `outbox_events` relayed to Kafka with Redis leader lock; batch 20, states `PENDING/SENDING/SENT/RETRY/DEAD` (3 attempts), `DEAD` creates `dlq_messages`. Kafka consumer dedupes via `processed_events`, retries handlers 3 times then DLQs. SSE subscriptions are in-memory by topic (`runtime`, `config`, `run:<id>`).
- `agent-runtime.ts`: registers outbox handlers (`wps.inbound.normalized`, `agent.run.requested`, `agent.run.control`, `wps.outbound.commands`, `platform.config.changed`). Creates runs with a fixed release selected by conversation canary bucket, drives Pi `Agent`/`AgentTool`/`beforeToolCall`/`finishTurn`, persists steps/events, pauses writes for approval, and resumes with `pending_state`.
- `release-service.ts`: creates/deletes Agents (`createAgent` auto-creates initial v1 with read-tool defaults; `deleteAgent` blocks agents bound to an app bot or with release/run history), creates immutable Agent versions/tool policies, validates, snapshots the release's App/Bot, creates releases targeted by `app_ref` (internally bound to the app's single bot), and maintains per-app `bot_deployment_state` for canary/activate/rollback; the global `deployment_state` mirrors the primary app for overview compatibility. Writes audit/outbox events.
- `seed.ts` `syncDefaultMcpServers()`: idempotently upserts 9 domain-specific MCP servers (one per domain: `mcp_calendar` 25, `mcp_drive` 23, `mcp_im` 15, `mcp_mail` 8, `mcp_user` 5, `mcp_dbsheet` 14, `mcp_meeting` 13, `mcp_airpage` 9, `mcp_airsheet` 8 = 120 tools), refreshes snapshots on startup, and migrates legacy `mcp_core` bindings/releases to the split services.
- `attachments.ts`: parses inbound WPS `message.content` file/image/audio/video metadata (notably `message.content.file.cloud {id, link_id, link_url}` and `rich_text.elements[].elements[].doc_content.file {id, link_id, link_url}` with `doc_content.text`), resolves cloud files via per-app `wps365-cli api get /v7/links/{link_id}/meta` then `/v7/drives/{drive_id}/files/{file_id}/meta` and `/content?format=markdown` (fallback `/download` saved to object storage), and builds the Agent prompt with attachment metadata/extracted text. `routes/webhooks.ts` extracts both `text_content.content` and `doc_content.text` from `rich_text` so document mentions are not dropped. Link resolution depends on WPS enterprise entitlement `interface_company_doc` (商业高级版/商业旗舰版), not OAuth scope; when unavailable the attachment keeps its `link_id`/`link_url` and the agent receives a clear entitlement error. Local images are metadata-only under the current text-only model route.
- `catalog.ts`: dynamic catalog initialized from `wps365-cli mcp tools --json` (all 120 curated tools across 9 domains, plus 5 friendly aliases such as `wps_calendar_list`), risk/auth classification (app-only 12, delegated-only 13, dual 95), and `executeWpsTool`, which executes any native MCP tool via per-app `wps365-cli mcp serve` or compatibility paths; `canonicalJson`/`parameterHash` bind approvals to arguments.
- `mcp-cli.ts`: persistent per-app `wps365-cli mcp serve --domains ...` sessions over stdio JSON-RPC; supports `tools/list`, `tools/call`, business `code` checks, timeout, and isolated config dir/token env using each app's App ID/Secret or injected token. Also runs `wps365-cli mcp tools --json` at startup to load the full curated catalog (120 tools / 9 domains) and fetches the current WPS application name via `wps365-cli api get /v7/developer/applications/current --token-type app` for profile sync.
- `auth.ts`: `wp_session` cookie (httpOnly, 8h), CSRF check (`X-CSRF-Token`) for non-GET `/api/v1` requests, permission checks from `packages/contracts`. `requirePermission`, `auditRequest`, and `ApiError` are the standard guards.
- `db.ts`: async PostgreSQL pool + `AsyncLocalStorage` transaction client; `all/get/run/transaction` are Promise-based, accept SQLite-style `?` placeholders (auto-converted to `$n`), `parseJson/json`, prefixed IDs. Schema uses `CREATE TABLE IF NOT EXISTS` plus idempotent `MIGRATION_SQL` (drops old single-row constraints, adds bot/app refs and `bot_deployment_state`); `DB_RESET_ON_START=true` drops/recreates `public` for tests. Seed runs only when `users` is empty and uses env values only to bootstrap the initial app/bot.
- `vault.ts`, `redis.ts`, `storage.ts`, `kafka.ts`, `model.ts`: OpenBao/Vault KV loader (`wps_*`, `model_api_key`), Redis locks/rate limits/cache, RustFS S3 uploads/exports, Kafka producer/admin client, and Pi OpenAI-completions model adapter.
- API errors use `{ code, message, trace_id, details? }`; request trace IDs come from `x-request-id` or a generated `trace` ID.

### Frontend

- `main.tsx` -> `App.tsx` (`QueryClient`, `BrowserRouter`, `AuthProvider`, `ToastProvider`, `ProtectedRoute`, per-route permission guards).
- `components/AppShell.tsx` renders permission-filtered navigation and polls deployment/overview/approvals.
- `lib/api.ts` calls same-origin `/api/v1/...`; login and `/auth/me` set module-level CSRF token; non-GET requests attach `X-CSRF-Token`; errors throw `ApiClientError`.
- `lib/auth.tsx` owns session/user/permissions and `can()`; `lib/types.ts` duplicates API response types manually (web does **not** import `packages/contracts`).
- Pages use TanStack Query for server state and local `useState` for forms; mutations invalidate query keys; reactive lists poll every 5s; overview/runtime/run detail use `EventSource` SSE streams.
- App CRUD uses `/api/v1/apps` with `If-Match` ETags; `AppBotPage` shows one card per WPS app with its inline implicit bot settings (default Agent, reply style, card template, welcome), secret rotation, per-app callback URLs, status toggles, and connection checks. `AgentsPage` supports creating agents (auto v1) and deleting unused agents; Agent Studio configures MCP services, tool whitelist (collapsible per business domain), Skill packages and Pi plugins, then saves a new immutable version, validates/tests and publishes to a selected App. UI primitives are in `components/ui.tsx`; styling is global `styles.css` (not Tailwind/Radix); ECharts is wrapped by `components/Chart.tsx`.

### Known demo boundaries

These are intentional/local gaps; confirm before treating behavior as production-ready:
- Model inference and WPS tool calls require real `MODEL_*` gateway config and per-app Vault credentials (`secret_ref`, used to obtain app tokens) or an injected `WPS365_ACCESS_TOKEN` for tests; without them runs fail clearly (`MODEL_CONFIG_INVALID`) and WPS CLI calls retry into DLQ. Delegated-identity tools (calendar/drive/mail) still need a user OAuth/delegated token.
- Skills are appended to the system prompt; Pi plugins are stored/toggled but not executed; quotas/DLP and some feature switches are not fully enforced (run creation enforces the Redis `runs_per_hour` quota).
- `steer`/`follow_up` input is drained after a run finishes; live steering is incomplete.
- Lease fields and Redis run lock exist, but lease expiry/fencing and crash recovery are not fully enforced. `WAITING_INPUT` is written by the built-in `ask_user` tool and resumed by chat replies; `TIMED_OUT` still has no writer.
- `beforeToolCall` ignores `approval_rules` details (all writes require approval); `decideApproval` enforces requester ownership (`requested_by` / conversation user) with `platform_admin` / `app_admin` / `ops` fallback, and relies on supplied `parameter_hash` when present.
- WPS user approval is text-command based (`批准` / `拒绝`) in chat; the `approval_card` outbound is a readable text prompt, not a native WPS interactive card.
- Skill Runner dependencies are image-managed (`SKILL_PYTHON_IMAGE`); there is no runtime `pip install`.
- `rollbackRelease` without an explicit target applies to the primary Bot and chooses the highest-numbered other release for that Bot; prefer passing an explicit release id.
- Callback actor fallback and `WPS_ALLOW_UNSIGNED=true` are local conveniences; harden before real deployment.
- Local WPS file attachments download via the chat resource endpoint and text extraction supports DOCX/XLSX/PPTX/plain text; PDF/images/other binary formats are saved but not auto-extracted.
- Console auth is still local cookie sessions; OIDC/SSO is not wired yet.

## Key Directories

| Path | Purpose |
|---|---|
| `apps/server/src/` | Fastify API, auth, PostgreSQL/Redis/OpenBao/S3/Kafka clients, runtime, release service, WPS security, real CLI MCP client |
| `apps/server/src/routes/` | Domain route modules (`auth`, `config`, `agents`, `plugins`, `runs`, `ops`, `webhooks`) |
| `apps/server/test/` | Integration tests (Vitest), currently one platform test file requiring local Docker middleware |
| `deploy/docker-compose.yml` | Local real middleware stack: PostgreSQL, Redpanda(Kafka), Redis, RustFS, OpenBao(Vault-compatible) |
| `apps/web/src/pages/` | Console pages grouped by area (overview, agents, releases, plugins, runs, ops, admin) |
| `apps/web/src/components/` | App shell, UI primitives, ECharts wrapper |
| `apps/web/src/lib/` | API client, auth context, formatting/status labels, hand-written types |
| `packages/contracts/src/index.ts` | Shared roles/permissions/tool/API types used by server; not consumed by web |
| `docs/` | Product, backend, frontend design docs plus bundled CLI guide |
| `wps365-cli` | Prebuilt macOS x86_64 CLI artifact; Linux hosts need a matching Linux build via `WPS365_CLI_PATH` |

## Development Commands

Requirements: Node 22+ (Node 24 verified; use Node 24 locally because the compiled server imports `@wps-agent/contracts` TypeScript source at runtime), pnpm 11 (`packageManager: pnpm@11.7.0`). No lint/format/CI configuration exists.

```bash
pnpm install                 # installs workspace deps; pnpm allowBuilds enables esbuild/protobufjs
pnpm dev                     # server :3001 (tsx watch) + web :5173 (Vite proxy /api,/webhooks)
pnpm dev:server              # backend only
pnpm dev:web                 # frontend only
pnpm build                   # contracts typecheck + server tsc -> apps/server/dist + web tsc/vite -> apps/web/dist
pnpm start                   # runs apps/server/dist/index.js; serves apps/web/dist if built
pnpm typecheck               # all workspace typecheck
pnpm test                    # server Vitest only
```

Important command constraints:
- Docker middleware: `docker compose -f deploy/docker-compose.yml up -d` (images use `REGISTRY`, default `docker.1ms.run`).
- `apps/server/src/env.ts` resolves `webDir` (`../web/dist`) and default CLI path (`../../wps365-cli`) from **process cwd**. Run server scripts from `apps/server` (pnpm filters do this); do not run `node apps/server/dist/index.js` from repo root.
- `.env` is **not loaded automatically**. Use `set -a; source .env; set +a` (or `node --env-file`); `.env.example` is a template only.
- Server defaults: `PORT=3001`, `HOST=0.0.0.0`, `DATABASE_URL` / `KAFKA_BROKERS` / `REDIS_URL` / `S3_*` / `VAULT_*` pointing at local compose, `WPS_MCP_MODE=cli`, `SEED_DEMO_DATA=false`. See `.env.example`.
- Reset local data with `DB_RESET_ON_START=true` or by dropping the database/Redis/RustFS bucket/OpenBao path; restart reseeds. Tests use `wps_agent_test` DB/schema reset.
- `pnpm build` then `pnpm start` is the production-style static-serving path. Build artifacts (`dist/`) and `.env` are ignored.

Safe bundled CLI checks (isolated config; never touch user config/keychain or real WPS data):

```bash
TMP=$(mktemp -d)
WPS365_CONFIG_DIR="$TMP" WPS365_KEYRING_BACKEND=file WPS365_ACCESS_TOKEN=dummy \
  ./wps365-cli version
WPS365_CONFIG_DIR="$TMP" WPS365_KEYRING_BACKEND=file WPS365_ACCESS_TOKEN=dummy \
  ./wps365-cli mcp doctor
rm -rf "$TMP"
```

CLI conventions: use `-o json`; `json/yaml` preserve the `{code,msg,data}` envelope; check business `code` even on exit 0; no automatic pagination; `--dry-run` still resolves auth; `mail` is delegated-only, `im message send` is app-only; writes have no universal idempotency key and must not be blindly retried; `update`/`spec update` are controlled changes; never run `config init`, `auth login`, `update`, or writes against the real environment during routine checks.

## Code Conventions & Common Patterns

### TypeScript / modules

- `strict: true`, ESM throughout (`"type": "module"`), no lint/format tooling; follow existing style (double quotes, semicolons, 2-space indent).
- Server uses `NodeNext` resolution: relative imports must include `.js` (e.g. `import { env } from "./env.js";`). Web uses `Bundler` resolution and `react-jsx`. There are no path aliases.
- Avoid `any`; reuse existing types in `apps/server/src/types.ts` and `packages/contracts/src/index.ts`.
- Server request parsing: use `requireBody`, `bodyString/bodyNumber/bodyBool/bodyObject/bodyArray` from `http.ts`; throw `apiError(status, code, message, details)` for expected client errors. Do not invent a second error shape.
- Permission-protected routes call `requirePermission(request, "permission")`; state-changing operations call `auditRequest(...)`. Auth is attached as `request.auth`; trace ID is `request._traceId`.
- DB access uses `all`/`get`/`run`/`transaction` and `SqlParam`; IDs use `newId("prefix")`; timestamps use `now()`; JSON columns use `json()`/`parseJson<T>()`. `transaction` cannot be nested; avoid `any` casts and dynamic SQL except existing whitelisted update-key patterns.
- Async work goes through `enqueueOutbox` and registered handlers, not fire-and-forget writes inside request handlers. For new topics, register in `agent-runtime.ts`/`events.ts` and use `isProcessed`/`markProcessed` for consumer idempotency. Runtime/SSE updates use `addRunEvent`/`emitSse` or `emitRuntimeChanged`.
- Config changes go through `release-service.ts`: never mutate a published Agent version or active release in place. Validate before release, snapshot App/Bot, audit, and emit config-change events.
- Secrets: only store/ref fingerprints (`fingerprintSecret`); never log or return plaintext. WPS signing/decryption helpers belong in `security.ts`.
- `packages/contracts` holds shared roles/permissions and server contracts. Changing a permission requires updating contracts, backend route guards, frontend `RequirePermission`/navigation, and tests.

### Frontend

- Add routes in `apps/web/src/App.tsx` and nav entries in `components/AppShell.tsx`; keep permissions aligned with `packages/contracts`.
- Pages are named exports (`export function FooPage()`); reuse `components/ui.tsx` primitives and global CSS classes in `styles.css` rather than adding another styling system. Status labels/tones/date helpers live in `lib/format.ts`.
- Use `api<T>()` from `lib/api.ts`; handle `ApiClientError` via `getErrorMessage`; query keys follow existing `["domain"]` / `["domain", id]` patterns; mutations invalidate affected lists and show `toast.push`.
- Edit forms hold local state, track dirty state, and send `If-Match` where the API requires it. Keep server state in TanStack Query; use Zustand only if explicitly introduced. SSE uses relative URLs and cookie auth via `EventSource`.
- Because web types are hand-maintained in `lib/types.ts`, update them whenever API response fields change; consider introducing generated/shared contracts only as a deliberate refactor.
- Component/UI labels are Chinese; keep terminology consistent with existing pages/README.

## Important Files

| File | Role |
|---|---|
| `apps/server/src/index.ts` | Server bootstrap, middleware, route registration, static SPA fallback |
| `apps/server/src/agent-runtime.ts` | Pi Agent loop, tool policy/approval pause/resume, outbox handlers, SSE run events |
| `apps/server/src/release-service.ts` | Agent version validation, config snapshots, releases, canary/activate/rollback |
| `apps/server/src/events.ts` | PostgreSQL outbox relay -> Kafka, consumer retry/DLQ, processed-event dedupe, SSE hub |
| `apps/server/src/db.ts` | PostgreSQL schema/access helpers and AsyncLocalStorage transaction wrapper |
| `apps/server/src/seed.ts` | Base users/agent/release/secrets/quotas; optional demo scenarios when `SEED_DEMO_DATA=true` |
| `apps/server/src/auth.ts` | Session cookie, CSRF, RBAC, error handler, auth hooks |
| `apps/server/src/security.ts` | Password hashing, WPS HMAC/KSO-1 signing, AES event encryption/decryption |
| `apps/server/src/catalog.ts` | Curated tool catalog, real CLI tool mapping/execution, canonical JSON/parameter hash |
| `apps/server/src/mcp-cli.ts` | Persistent `wps365-cli mcp serve` stdio JSON-RPC client (`tools/list`, `tools/call`) |
| `apps/server/src/vault.ts`, `redis.ts`, `storage.ts`, `kafka.ts`, `model.ts` | OpenBao/Vault KV, Redis helpers, RustFS S3, Kafka client, OpenAI-compatible model adapter |
| `deploy/docker-compose.yml`, `.env.real.example` | Local real middleware stack and environment template |
| `apps/server/src/routes/*.ts` | API/webhook route modules; register new domain here |
| `apps/server/test/platform.test.ts` | End-to-end API/integration coverage |
| `apps/web/src/App.tsx` | Route table, permission guards, query client |
| `apps/web/src/components/AppShell.tsx` | Shell/navigation/global polling |
| `apps/web/src/components/ui.tsx` | Shared UI primitives, modal/confirm, toast, loading/error states |
| `apps/web/src/lib/api.ts` | Fetch wrapper and CSRF/error handling |
| `apps/web/src/lib/auth.tsx` | Auth context, login/logout, deployment query |
| `apps/web/src/lib/types.ts` | Duplicated frontend API types |
| `packages/contracts/src/index.ts` | Roles, permissions, tool/error/API shared types |
| `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json` | Workspace scripts and compiler baseline |
| `README.md` | Operator/developer quickstart and local-vs-production mapping |
| `docs/enterprise-wps-agent-platform-*.md` | Target design documents; not a description of every local shortcut |
| `docs/wps365-cli-agent-development.md` | Authoritative bundled CLI usage/limitations |
| `wps365-cli` | Prebuilt CLI binary used by optional MCP validation |

## Runtime/Tooling Preferences

- Use Node.js 22+; Node 24 is the verified local runtime. Use pnpm 11 (`pnpm@11.7.0`), not npm/yarn. `pnpm-workspace.yaml` allows builds for `esbuild` and `protobufjs`.
- Real local development requires the Docker middleware stack (`deploy/docker-compose.yml`): PostgreSQL 16, Redpanda(Kafka), Redis 7, RustFS(S3), OpenBao(Vault-compatible). Model calls need an OpenAI-compatible gateway; WPS calls need real CLI credentials. No Ollama/mock provider is used.
- Vite dev server runs on `5173` and proxies `/api` and `/webhooks` to `127.0.0.1:3001`; the backend static server uses `apps/web/dist` and SPA fallback for non-API/non-webhook GETs.
- The server is cwd-sensitive and does not load `.env`; prefer `pnpm --filter @wps-agent/server ...` scripts or `cd apps/server`.
- PostgreSQL helpers are async; `transaction` uses AsyncLocalStorage and nested calls join the outer transaction. Keep transactions short; avoid network calls inside transactions except the outbox/seed paths already doing so.
- `wps365-cli mcp serve` is spawned per domain set with an isolated temp config dir unless `WPS365_CONFIG_DIR` is set; tokens come from `WPS365_ACCESS_TOKEN` or OpenBao (`wps_access_token`). Business `code != 0` is treated as tool failure.
- Bundled CLI is macOS x86_64; Linux hosts must set `WPS365_CLI_PATH` to a Linux build (e.g. `/opt/wps365-cli`). Treat CLI/spec upgrades as controlled changes and regression-test afterward.
- Before changing generated/runtime data, remember `dist/`, logs, `.env`, Postgres/Redis/RustFS/OpenBao volumes, and secrets are not source. Do not commit credentials or runtime artifacts.

## Testing & QA

- Framework: Vitest 3.2.4; `pnpm test` runs `pnpm --filter @wps-agent/server test` (`vitest run`). There is no Vitest config, coverage threshold, web test script, or CI workflow.
- `pnpm test` requires the Docker middleware stack running. `apps/server/test/platform.test.ts` creates/uses database `wps_agent_test` (schema reset via `DB_RESET_ON_START=true`), starts local HTTP stubs for the OpenAI-compatible model and WPS API (`WPS365_API_BASE`) in the test process, and spawns the real server via `tsx src/index.ts` on **hardcoded port 3107** with `NODE_ENV=test` and isolated per-run Kafka group `wps-agent-platform-test-<pid>`/OpenBao path/S3 bucket `*-test`.
- It polls `/healthz`, logs in as `admin@wps.local / Admin@123`, and uses `request`/`api`/`waitFor`/`waitRun` helpers with cookie + CSRF. Real `wps365-cli mcp serve` is exercised through the WPS HTTP stub; the Pi openai-completions adapter is exercised through the model stub.
- Current coverage: auth/CSRF, read-only Pi run + real CLI tool, write approval pause/resume, release create/validate/test/canary/activate/rollback, signed/encrypted WPS event + challenge, RBAC, and canonical JSON/parameter hash. `afterAll` sends `SIGTERM` (graceful shutdown closes Kafka/Redis/DB/CLI sessions) and closes stubs.
- Known gaps to account for when extending:
  - `apps/server/tsconfig.json` includes only `src/**/*.ts`, so tests are **not typechecked** by `pnpm typecheck`; run `pnpm test` and, if needed, a direct test typecheck.
  - No negative security tests yet (bad signature, stale timestamp/replay, KSO-1/callback/bot paths, decrypt failure) and no approval tamper/reject/expire cases.
  - No coverage for cancellation, leases/fencing, retries, DLQ replay, SSE, skills/MCP/plugins, secrets rotation, app/bot config conflicts, quotas/model routes, audit export, or static SPA fallback.
  - Fixed port 3107 means parallel/repeated test runs can collide; tests require local middleware and a Linux `wps365-cli` (or `WPS365_CLI_PATH`); `DEMO_PASSWORD` override breaks the test login; fixed nonce/time are used in signed-event tests.
- For UI changes, run the actual console and verify the surface; there is currently no automated frontend test stack. `pnpm dev` (or `pnpm build && pnpm start`) plus browser login is the manual check; confirm no console errors and exercise permissions/empty states/error states.
- Standard verification after code changes: `pnpm typecheck`, relevant `pnpm test` (with middleware up), and `pnpm build` (then smoke `pnpm start` when static serving/runtime wiring changed). Do not run the CLI against real WPS credentials or live data during routine checks; use isolated `WPS365_CONFIG_DIR`/`WPS365_KEYRING_BACKEND=file`/`WPS365_ACCESS_TOKEN=dummy` or the test WPS stub.
