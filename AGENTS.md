# Repository Guidelines

## Project Overview

`wps-agent-platform` is a pnpm monorepo (`apps/server`, `apps/web`, `packages/contracts`) that runs a WPS 365 collaboration Agent platform.

- **Deployment model**: one deployment instance manages multiple WPS apps, with no multi-tenancy. Do not add `tenant_id`, tenant RLS, or in-instance tenant routing; isolate by app configuration and scale by deploying independent instances.
- **WPS apps**: each WPS app has one implicit bot (`bots.app_ref` unique), per-app Vault secret refs, a default Agent, and canary/active release state. Apps are managed in PostgreSQL through the console/API; environment variables are bootstrap defaults only.
- **Runtime stack**: Fastify 5 + TypeScript, PostgreSQL (`pg`), Kafka/Redpanda (`kafkajs`), Redis (`ioredis`), S3-compatible storage (RustFS in Compose), OpenBao/Vault KV v2, Pi Agent Core/Pi AI, real `wps365-cli` MCP/API execution, OpenAI-compatible model gateway, and a pooled Python Skill Runner.
- **Console**: React 19 + Vite + React Router + TanStack Query + ECharts + `lucide-react`.
- **Docs**: `README.md` is the operator/developer guide. `docs/enterprise-wps-agent-platform-*.md` are target designs (not implementation truth). `docs/wps365-cli-agent-development.md` is authoritative for WPS CLI behavior and limitations.

## Architecture & Data Flow

### Server bootstrap and HTTP

- Entry `apps/server/src/index.ts`: `initSecrets()` -> `initToolCatalog()` (warns/degrades if CLI unavailable) -> `initSchema()` -> `initRedis()` -> `initStorage()` -> Fastify plugins/parsers -> trace-ID middleware -> `/healthz` -> `registerAuthHooks()` -> route modules -> `initRuntime()` -> `initKafka()`/consumer/outbox relay -> `seedDatabase()` -> optional `apps/web/dist` static serving with SPA fallback.
- Route modules live in `apps/server/src/routes/*.ts` and export `register<Domain>Routes(app)`; register new modules in `index.ts`.
- Console API is under `/api/v1`; console auth, CSRF, RBAC, and the standard error handler are installed by `registerAuthHooks()` in `auth.ts`. Webhooks and `/healthz` bypass console auth.
- `WPS_ALLOW_UNSIGNED=true` and demo passwords are development-only.

### Inbound WPS message -> agent run

1. `routes/webhooks.ts` handles legacy and per-app endpoints under `/webhooks/wps/...` for events, card callbacks, bot callbacks, and challenges.
2. Verify event HMAC/AES, KSO-1 card signatures, or bot signature against the resolved app; reject stale events; ignore unsupported event types with 200.
3. Store raw payload in S3 (`inbound/raw/<id>.json`) and transactionally insert `inbound_events` + an outbox event `wps.inbound.normalized`.
4. Outbox relay publishes to Kafka; consumer calls `handleNormalizedEvent()` / `handleMessageEvent()` in `agent-runtime.ts`.
5. Resolve sender display name and attachments, upsert conversation keyed by `conversation_key`, store inbound message, and decide:
   - attachment-only message -> save pending input and reply with intent prompt;
   - active `WAITING_INPUT` run -> enqueue `agent.run.control` `input_resume` (after lazy stale check);
   - active `WAITING_APPROVAL` run + text command (`批准`/`拒绝`, etc.) -> enqueue approval decision;
   - active run + normal message -> queue `run_inputs` (`steer`/`follow_up`; currently drained after run completion);
   - otherwise -> `createRun()`.
6. `createRun()` enforces the `runs_per_hour` Redis/DB quota, chooses a per-bot release via `selectReleaseForConversation()` (`bot_deployment_state`, canary bucket from `sha1(conversation_key) % 100`, fallback global), pins `config_release_id`, sends an immediate acknowledgement, and enqueues `agent.run.requested`.
7. `executeRun()` acquires the Redis run lock, loads the pinned release config, builds conversation history, creates a Pi `Agent`, runs tools/turns, persists `run_steps`/`tool_executions`/events, and finalizes the run.
8. Outbound messages are deduped by `outbound_messages.command_id`; `wps_im_message_send` currently calls WPS REST `POST /v7/messages/create` directly with the app token rather than through MCP.

### Tool policy, approvals, and user interaction

- `loadReleaseConfig()` loads the release, Agent version, model route, tool policy, approved+enabled skills, plugins, and MCP servers.
- `allowedToolDefs()` resolves enabled MCP tools against the catalog/allowlist/denylist, adds `skill_run` only for bound Python skills when policy permits, and adds built-in `ask_user` unless explicitly denied.
- `beforeToolCall`:
  - unknown/disallowed tools -> `policy_denied`;
  - all `write` and `high-risk` tools normally require approval (the `write_tools_enabled` switch can disable writes);
  - approval inserts `approvals` with `parameter_hash = SHA-256(canonicalJson(args))`, 30-minute expiry, `WAITING_APPROVAL`, and a text approval prompt;
  - `ask_user` pauses as `WAITING_INPUT` with a stored `pending_state`.
- Approval decisions verify `parameter_hash`, expiry, and requester ownership (`requested_by` or conversation user ID). The requester can approve from WPS chat (`批准`/`拒绝`) or console; `platform_admin`/`app_admin`/`ops` retain fallback approval permissions. Resuming rechecks policy before executing the pending tool.
- `ask_user` replies are handled as `input_resume`, not new runs. `WAITING_APPROVAL`/`WAITING_INPUT` resumes reuse the stored Pi message state.
- `loadConversationHistory()` loads prior messages for new runs, filters transient assistant notices, merges same-role messages, and caps history (last 24 messages, 12k chars total, 3k per message).
- `reapStaleRuns()` runs at startup and on `RUN_REAPER_INTERVAL_MS` (default 30s), terminalizing `WAITING_INPUT`, `WAITING_APPROVAL`, `QUEUED`, and lease-expired `RUNNING` runs as `TIMED_OUT`; it expires pending approvals/inputs and clears stale attachment context. `handleMessageEvent()` lazily expires a stale active run before routing a new message.

### Eventing, middleware, and SSE

- `events.ts`: `OUTBOX_TOPICS` includes `wps.inbound.normalized`, `agent.run.requested`, `agent.run.control`, `wps.outbound.commands`, `platform.config.changed`, `platform.audit`.
- `enqueueOutbox()` writes `outbox_events`; relay uses a Redis leader lock, batch size 20 with `FOR UPDATE SKIP LOCKED`, publishes Kafka envelopes, retries, and writes dead letters to `dlq_messages` after 3 attempts. `KAFKA_DISABLED=true` dispatches handlers locally for development.
- Consumer idempotency uses `processed_events` (`isProcessed`/`markProcessed`); add new topics to the consumer subscription and register a handler.
- SSE hub is in-memory per instance with topics `runtime`, `config`, and `run:<id>`; endpoints are `/api/v1/runtime/stream` and `/api/v1/runs/:id/stream`.
- Wrappers: `redis.ts` (locks, rate limits, semaphores, JSON cache), `storage.ts` (S3 refs `s3://bucket/key`, upload/read/delete/presign), `vault.ts` (KV v2 secrets and fingerprints), `kafka.ts` (lazy producer/client).

### Model routing, skills, and releases

- `model.ts` resolves route `base_url`/`model`/`provider` or env fallback, chooses API key in order route `api_key_ref` -> route secret -> global `model_api_key` -> `MODEL_API_KEY`, applies `limits` (`max_tokens`, `timeout_ms`, `max_concurrency`, `context_window`), and enforces per-route concurrency with a Redis semaphore. Route CRUD is in `routes/plugins.ts`; routes referenced by releases cannot be disabled/deleted. `fallbacks` and `dlp_policy` are stored but not yet executed.
- `skills.ts` parses `SKILL.md` or ZIP packages with safe extraction limits, validates `manifest.json`, requirements, Python scripts, file hashes, and approval status. Only `APPROVED` + `ENABLED` skills are injected into prompt/tools.
- `skill-runner.ts` materializes a skill to `SKILL_CACHE_DIR`, validates the requested script, and calls configured `SKILL_RUNNER_URL` endpoints round-robin with `X-Skill-Runner-Token` and a local concurrency cap. If no URL is set it falls back to one-shot hardened `docker run`. `deploy/skill-runner/runner.py` is a long-lived Python HTTP pool with per-call temp workdirs, timeouts, rlimits, output truncation, and context env vars (`SKILL_RUN_ID`, `SKILL_USER_ID`, `SKILL_APP_ID`, `SKILL_CONVERSATION_ID`).
- Skill dependencies must be baked into `SKILL_PYTHON_IMAGE`; `requirements.txt` is recorded only. There is no runtime `pip install`. Runner network is configured by `SKILL_RUNNER_NETWORK` (default `bridge`) and is not restricted per skill manifest.
- `release-service.ts` creates immutable Agent versions/tool policies and config releases, validates before create/activate, snapshots app/bot state, computes content hashes, and handles per-bot canary/activate/rollback. Runs always pin a `config_release_id`; never mutate published versions or releases in place.
- `app-service.ts` owns app CRUD, implicit bot rows, per-app Vault secret refs, WPS profile sync, connection tests, and CLI auth resolution.

### Frontend

- `main.tsx` -> `App.tsx`: `QueryClientProvider` -> `BrowserRouter` -> `AuthProvider` -> `ToastProvider` -> `ProtectedRoute` + `AppShell`, with per-route `RequirePermission`.
- Data fetching uses TanStack Query keys such as `["apps"]`, `["agents"]`, `["releases"]`, `["skills"]`, `["runs", status]`, `["run", id]`, `["approvals", status]`, `["runtime-overview"]`, `["deployment"]`; mutations invalidate relevant keys and toast.
- Reactive views poll (5s runs/approvals, 15-20s runtime/deployment) or use `EventSource` (`/api/v1/runtime/stream`, `/api/v1/runs/:id/stream`).
- Console types are hand-maintained in `apps/web/src/lib/types.ts` and must be updated when API response fields change. UI labels are Chinese; reuse existing terminology.

## Key Directories

| Path | Purpose |
|---|---|
| `apps/server/src/index.ts` | Server bootstrap, middleware, route registration, static SPA fallback, shutdown |
| `apps/server/src/routes/` | Domain API/webhook route modules (`auth`, `config`, `agents`, `plugins`, `runs`, `ops`, `webhooks`) |
| `apps/server/src/agent-runtime.ts` | Pi Agent loop, outbox handlers, tool policy, approvals/input pause-resume, history, attachments, outbound |
| `apps/server/src/events.ts` | Outbox relay, Kafka publisher/consumer, retries/DLQ, processed-event dedupe, SSE hub |
| `apps/server/src/release-service.ts` | Agent version validation, immutable release snapshots, canary/activate/rollback |
| `apps/server/src/app-service.ts` | Multi-app CRUD, implicit bot management, Vault refs, WPS profile sync |
| `apps/server/src/db.ts` | PostgreSQL pool, schema/migrations, query helpers, IDs/timestamps/JSON |
| `apps/server/src/catalog.ts`, `mcp-cli.ts` | Curated 120-tool WPS catalog and real `wps365-cli` process/API client |
| `apps/server/src/attachments.ts`, `document-text.ts` | Inbound attachment download/extraction and DOCX/XLSX/PPTX/plain-text parsing |
| `apps/server/src/skills.ts`, `skill-runner.ts` | Skill package parsing/review and pooled/fallback Python execution |
| `apps/server/src/model.ts` | Model route resolution, per-route API keys/limits/concurrency, OpenAI-compatible stream adapter |
| `apps/server/src/vault.ts`, `redis.ts`, `storage.ts`, `kafka.ts` | Infrastructure clients |
| `apps/server/test/platform.test.ts` | Real integration/Vitest suite |
| `apps/web/src/` | React console: `App.tsx`, `components/`, `pages/`, `lib/` |
| `packages/contracts/src/index.ts` | Shared roles/permissions/labels/types used by the server |
| `deploy/docker-compose.yml`, `deploy/skill-runner/runner.py` | Local middleware stack and Python Skill Runner service |
| `docs/` | CLI guide and target design documents |

## Development Commands

Requirements: Node.js 24, pnpm 11 (`packageManager: pnpm@11.7.0`), Docker + Docker Compose, and an external Linux `wps365-cli` binary (`WPS365_CLI_PATH`, e.g. `/opt/wps365-cli`). There is no lint/format script or CI workflow.

```bash
# Start local middleware + Skill Runner
docker compose -f deploy/docker-compose.yml up -d

# Configure and export environment (.env is NOT loaded automatically)
cp .env.example .env
# edit .env (database, Kafka, Redis, S3, Vault, model, WPS, CLI, runner)
set -a; source .env; set +a

pnpm install
pnpm dev                 # server :3001 via tsx watch + web :5173 via Vite
pnpm dev:server          # backend only
pnpm dev:web             # frontend only
pnpm typecheck           # all workspaces
pnpm build               # contracts check + server dist + web dist
pnpm start               # require prior build; serves web/dist
pnpm test                # server Vitest integration suite
```

- **CWD matters**: `apps/server/src/env.ts` resolves `webDir`, default CLI path, and skill cache relative to `process.cwd()`. Use `pnpm --filter @wps-agent/server ...` or run from `apps/server`; do not run `node apps/server/dist/index.js` from the repo root.
- **Reset/reseed**: first start initializes schema and baseline accounts/app/config (no demo runs by default). `DB_RESET_ON_START=true` drops/recreates the `public` schema; `SEED_DEMO_DATA=true` adds demo conversations/runs/metrics. Seed only inserts when `users` is empty.
- **Data/artifacts**: runtime data is under `apps/server/data/` (including `skill-cache/` and uploads), ignored by Git. Build output (`dist/`), `.env`, logs, coverage, and `*.tsbuildinfo` are ignored.
- Compose default ports: PostgreSQL `5432`, Redis `6379`, Redpanda/Kafka `9092` (admin `9644`), RustFS S3 `9000` (console `9001`), OpenBao `8200`, Skill Runner `8130`. Compose defaults use the mirror registry `docker.1ms.run`; OpenBao runs in `-dev` mode with dev creds.
- `pnpm test` starts the server on hardcoded port `3107`; keep it free and use a clean shell environment (exported overrides such as `DEMO_PASSWORD`, `KAFKA_DISABLED`, or non-default `WPS_*` can leak into tests).

## Code Conventions & Common Patterns

### TypeScript and modules

- Strict ESM everywhere, double quotes, semicolons, 2-space indentation; avoid `any`.
- Server uses `NodeNext`: relative imports **must include `.js`** (`import { env } from "./env.js"`). Web uses `Bundler` resolution: no extensions (`../lib/api`).
- Reuse server types in `apps/server/src/types.ts` and `packages/contracts/src/index.ts`. Shared row/JSON helpers are often local per module; follow neighboring style.

### HTTP, errors, and audit

- Throw expected errors with `apiError(status, code, message, details?)`; response shape is `{ code, message, trace_id, details? }`. Never invent another error format.
- Parse request bodies with `requireBody` + `bodyString` / `bodyNumber` / `bodyBool` / `bodyObject` / `bodyArray` from `http.ts`.
- Trace ID: `request._traceId` (from `x-request-id` or `newId("trace")`); include it in errors and audit.
- Protected routes start with `requirePermission(request, "permission")`. State-changing console actions call `auditRequest(request, action, resourceType, resourceId, detail)`. Runtime/system actions call `audit(...)`.
- Changing a permission requires updating `packages/contracts/src/index.ts`, server route guards, and web `RequirePermission`/navigation (web has its own strings/labels and does not import contracts).

### Database and persistence

- Use async `all<T>()`, `get<T>()`, `run()`, and `transaction()` from `db.ts`. SQL is written with `?` placeholders and converted by `toPgSql()`; params are `SqlParam`. `transaction()` joins an outer AsyncLocalStorage transaction rather than creating savepoints; keep transactions short and avoid network calls inside them.
- Use `newId("prefix")` (`run_`, `msg_`, `conv_`, `appr_`, `evt_`, `in_`, `out_`, `audit_`, etc.), `now()` for ISO timestamps, `json()`/`parseJson<T>()` for JSON columns, and whitelisted dynamic update keys.
- Schema changes use `CREATE TABLE IF NOT EXISTS` + idempotent `MIGRATION_SQL`; do not assume a migration framework.
- Idempotency patterns: `inbound_events` external IDs, `runs.idempotency_key`, `tool_executions(run_id, tool_call_id)`, `processed_events`, `outbound_messages.command_id`, and conditional approval updates.

### Secrets, policy, and releases

- Never log/return plaintext secrets; store Vault references and fingerprints only (`secrets` table, `fingerprintSecret`). Per-app WPS secrets and optional per-route model API keys live in Vault.
- Never expose unrestricted `wps365-cli api` as a model tool. Use the curated `catalog.ts` MCP/friendly tools with allowlists; writes require approval and `parameter_hash` validation.
- Do not mutate published Agent versions, tool policies, or releases in place. Create a new version/policy, validate, publish, and activate a new release.
- Approval resumes must re-check `write_tools_enabled`, approval status/expiry, requester ownership, and `parameter_hash` before executing.
- User-facing approvals are requester-bound; admin roles are fallback approvers. `approval_rules` details and risk overrides are not yet enforced beyond the generic write/high-risk rule.

### Async work, outbox, and SSE

- Trigger state transitions through `enqueueOutbox()` and registered handlers rather than fire-and-forget writes inside HTTP handlers. New topics must be added to `OUTBOX_TOPICS`, consumed, and idempotently handled.
- Runtime updates use `addRunEvent()`, `emitSse()`, and `emitRuntimeChanged()`.
- Use Redis helpers for locks, rate limits, cache expiry, and semaphores; handle unavailable infrastructure with the established startup/error behavior.

### Frontend conventions

- Add routes in `apps/web/src/App.tsx` and permission-filtered nav entries in `components/AppShell.tsx`.
- Use named page exports (`export function FooPage()`), `components/ui.tsx` primitives, `lucide-react` icons, `components/Chart.tsx`, and global `styles.css` classes. Do not introduce Tailwind/Radix/CSS modules/Zustand.
- Use `api<T>()` from `lib/api.ts`; handle failures via `getErrorMessage` / `ApiClientError`; non-GET requests get `X-CSRF-Token` automatically. App/bot saves use `If-Match`.
- Update `lib/types.ts` with API field changes. Keep Chinese labels/terminology consistent with existing pages.
- Use `EventSource` for streaming views and polling intervals already established; avoid adding duplicate polling.

### Skills and model routes

- Skill packages must include `SKILL.md`; optional `manifest.json` declares runtime/scripts/requirements. Python execution is only through `skill_run` and bound, approved, enabled skills. Keep `skill_run` bounded by manifest script allowlist and do not add runtime package installation.
- Model route limits are enforced in `model.ts`; edit limits through route CRUD, not only env vars. Route API keys are Vault-backed and never returned in plaintext. A route referenced by a release must remain usable.

## Important Files

| File | Role |
|---|---|
| `apps/server/src/index.ts` | Bootstrap sequence, route registration, static serving, graceful shutdown |
| `apps/server/src/env.ts` | CWD-relative environment resolution and defaults; `.env` is not auto-loaded |
| `apps/server/src/db.ts` | Pool, schema/migrations, query/transaction helpers, ID/time/JSON utilities |
| `apps/server/src/agent-runtime.ts` | Core run execution, Pi Agent, outbox handlers, approvals, input resume, history, attachments |
| `apps/server/src/events.ts` | Outbox, Kafka producer/consumer, DLQ, SSE |
| `apps/server/src/release-service.ts` | Agent versions, validation, releases, canary/activate/rollback, deployment summary |
| `apps/server/src/app-service.ts` | App/bot CRUD, Vault refs, WPS profile sync, CLI auth |
| `apps/server/src/routes/webhooks.ts` | WPS event/callback/bot verification, normalization, ingestion |
| `apps/server/src/routes/runs.ts` | Conversations, runs, SSE, approvals, dev simulation |
| `apps/server/src/routes/plugins.ts` | MCP, skills, Pi plugins, model routes, quotas |
| `apps/server/src/routes/config.ts` | Deployment, apps, secrets |
| `apps/server/src/routes/ops.ts` | Runtime/health/metrics, switches, DLQ, audits, users |
| `apps/server/src/catalog.ts`, `mcp-cli.ts` | 120-tool curated WPS catalog and CLI/MCP execution client |
| `apps/server/src/skills.ts`, `skill-runner.ts` | Skill package parser and runner client/fallback |
| `apps/server/src/model.ts` | Model route resolution, API keys, limits, concurrency, health |
| `apps/server/src/attachments.ts`, `document-text.ts`, `wps-directory.ts` | Attachment extraction, document parsing, display-name lookup |
| `apps/server/src/auth.ts`, `audit.ts`, `security.ts`, `http.ts` | Auth/CSRF/RBAC, audit, WPS crypto, standard errors/body helpers |
| `apps/server/src/seed.ts` | Baseline users/app/bot/agent/release/secrets/switches/quotas; optional demo data |
| `apps/server/test/platform.test.ts` | Only automated suite; spawns real server + real middleware + stubs |
| `apps/web/src/App.tsx`, `components/AppShell.tsx` | Frontend routes, permission guards, navigation, global polling |
| `apps/web/src/lib/api.ts`, `auth.tsx`, `types.ts` | API client/CSRF, auth context, hand-maintained API types |
| `apps/web/src/components/ui.tsx`, `styles.css` | Shared UI primitives and global styling |
| `deploy/docker-compose.yml` | Local PostgreSQL/Kafka/Redis/RustFS/OpenBao/Skill Runner stack |
| `deploy/skill-runner/runner.py` | Python HTTP worker pool, rlimits, timeouts, artifact reporting |
| `packages/contracts/src/index.ts` | Server shared roles, permissions, labels, and API/tool types |
| `README.md`, `.env.example`, `.env.real.example` | Setup, middleware, environment templates |
| `docs/wps365-cli-agent-development.md` | Authoritative CLI conventions/limitations |

## Runtime/Tooling Preferences

- Use Node.js 24 and pnpm 11; do not substitute npm/yarn/Bun. `packages/contracts` exports TypeScript source consumed by the server at runtime, so Node 24 is the verified runtime.
- Server dependencies: Fastify 5, `pg`, `kafkajs`, `ioredis`, AWS S3 SDK, `fflate`, `@earendil-works/pi-agent-core`/`pi-ai`. Web dependencies: React 19, Vite, TanStack Query, ECharts, `lucide-react`.
- Local middleware is required for the server to boot: PostgreSQL, Redis, Kafka/Redpanda, S3/RustFS, and OpenBao/Vault. `initSecrets()` fails fast if Vault cannot be read; `initToolCatalog()` degrades if the CLI is unavailable.
- `SKILL_RUNNER_URL` empty triggers a per-call local `docker run` fallback; `.env.example`/`.env.real.example` point to the long-lived runner at `http://127.0.0.1:8130`. The Python runner uses only the standard library and `SKILL_PYTHON_IMAGE` must contain any third-party packages. Set `SKILL_RUNNER_TOKEN` in shared/networked environments.
- WPS CLI: current checkout uses an external Linux binary via `WPS365_CLI_PATH` (default resolves from cwd); the previous tracked macOS binary was removed. Never run `config init`, `auth login`, `update`, or real WPS writes during routine checks. Use isolated config for probes:

```bash
TMP=$(mktemp -d)
WPS365_CONFIG_DIR="$TMP" WPS365_KEYRING_BACKEND=file WPS365_ACCESS_TOKEN=dummy /opt/wps365-cli version
WPS365_CONFIG_DIR="$TMP" WPS365_KEYRING_BACKEND=file WPS365_ACCESS_TOKEN=dummy /opt/wps365-cli mcp doctor
rm -rf "$TMP"
```

- Inbound files: local WPS attachments download via chat resource URL; cloud files resolve via link/file metadata and markdown/content export. DOCX/XLSX/PPTX/plain text are parsed; images/audio/video are metadata-only. Attachment text is capped before prompt injection.

## Testing & QA

- Framework: Vitest 3 (`vitest run`) with no Vitest config, setup file, coverage config, or web test script. The only suite is `apps/server/test/platform.test.ts` (currently 18 tests; 17 end-to-end + helper test). No CI workflow, lint, or format checks.
- Run from repo root with middleware up: `pnpm test`. Direct/filtered:
  ```bash
  pnpm --filter @wps-agent/server exec vitest run test/platform.test.ts
  pnpm --filter @wps-agent/server exec vitest run test/platform.test.ts -t "pauses write tool"
  ```
- `platform.test.ts` spawns the real server via `tsx src/index.ts` on **hardcoded port 3107**, `NODE_ENV=test`, `DB_RESET_ON_START=true`, creates/resets `wps_agent_test`, clears selected Redis keys, starts in-process model/WPS HTTP stubs, and requires reachable PostgreSQL, Redis, Kafka/Redpanda, RustFS/S3, OpenBao/Vault, and a real Linux `wps365-cli` (`/opt/wps365-cli` or `WPS365_CLI_PATH`). Skill Runner is not exercised by the current suite.
- Tests are stateful/order-coupled and share one server/DB/session. Keep test files sequential if adding more (no `fileParallelism: false` config exists); avoid assumptions that previously created app/agent/release rows are absent. `afterAll` sends `SIGTERM` with a short wait; ensure port 3107 is free.
- Test env overrides are partial; do not export non-default `DEMO_PASSWORD` (test login uses `Admin@123`), and avoid exporting production `KAFKA_DISABLED`/WPS settings into the test shell. `WPS_ALLOW_UNSIGNED=true` is forced by the test harness, while signed event tests still verify HMAC.
- Server `tsconfig.json` includes only `src/**/*.ts`; `apps/server/test/` is not typechecked by `pnpm typecheck`. No web automated tests exist; verify UI changes manually in a browser at `:5173` or built `:3001`.
- Standard verification after behavior changes: `pnpm typecheck`, relevant `pnpm test`, `pnpm build`; smoke `/healthz` and the affected page/API. For pure docs/config changes, verify referenced paths/commands and structure.

### Known Boundaries

- Console auth is local cookie sessions; OIDC/SSO/KMS are not wired, OpenBao is dev-mode in Compose, and `WPS_ALLOW_UNSIGNED`/demo credentials are local-only.
- All write/high-risk tools currently require approval; `approval_rules` details and risk overrides are ignored. Runtime Agent/tool-version limits beyond route limits, DLP/fallbacks, and live steering are incomplete. Stale lease-expired runs are terminalized by the reaper, but automatic crash recovery/fencing of in-flight work is not implemented.
- Pi plugins are stored/toggled but not executed; only `write_tools_enabled` is checked among feature switches.
- Skill dependencies are image-managed (no runtime `pip install`); per-skill `manifest.network` is not enforced. Runner exposes network by default unless container/network policy restricts it.
- Images/audio/video and binary attachment formats without a text extractor are stored but not parsed; cloud attachment resolution depends on WPS enterprise entitlements and scopes.
- `model_routes.fallbacks` and `dlp_policy` are not executed; model provider table lacks CRUD routes; metrics/overview callback values depend on seeded demo data.
