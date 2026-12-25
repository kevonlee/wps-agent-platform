# Repository Guidelines

## Project Overview

`wps-agent-platform` is a pnpm monorepo containing a runnable enterprise WPS 365 Agent platform and the bundled `wps365-cli` artifact/docs. The platform is a **single deployment instance for one WPS app, one app Bot, and one primary Agent**; it intentionally has **no multi-tenancy**. Multiple Agents or Bots are handled by deploying independent instances.

Current implementation is a self-contained local demo:
- Backend: Fastify + TypeScript + `node:sqlite`, with Pi Agent Core (`@earendil-works/pi-agent-core` / `@earendil-works/pi-ai`).
- Frontend: React 19 + Vite + React Router + TanStack Query + ECharts.
- Local adapters replace production PostgreSQL/Kafka/Redis/object storage/KMS/OIDC, and tool/model execution is mocked for offline development.
- Production target designs live in `docs/enterprise-wps-agent-platform-*.md`; `README.md` maps local adapters to those designs.

Non-negotiable product constraints:
- **No tenancy model**: do not add `tenant_id`, tenant RLS, or in-instance multi-Agent routing. Scale by copying deployment instances.
- **Write tools require human approval**; never auto-execute or auto-retry writes. Approval is bound to run/tool/arguments; validate status and `parameter_hash` on resume.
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
  -> ingestInboundEvent -> outbox_events
  -> in-process Outbox relay (apps/server/src/events.ts)
  -> wps.inbound.normalized -> handleNormalizedEvent
  -> conversation/message/run -> agent.run.requested
  -> executeRun -> Pi Agent Core + faux provider + catalog tools
  -> beforeToolCall policy/allowlist/approval
  -> approval_resume or final answer -> wps.outbound.commands
  -> mock outbound + REST/SSE console updates
```

### Backend

- Entry `apps/server/src/index.ts`: `initSchema()` -> `seedDatabase()` -> Fastify plugins/parsers -> register route modules -> `initRuntime()` -> `startOutboxRelay()` -> optional static `apps/web/dist` serving.
- Route modules in `apps/server/src/routes/`: each exports `register<Domain>Routes(app)` and is registered in `index.ts`.
- `routes/webhooks.ts`: unauthenticated `/webhooks/wps/{challenge,event,callback,bot}`. Event path verifies HMAC, timestamp freshness, and AES-128-CBC decryption. Card path verifies KSO-1; bot path checks optional signature. All normalize to one event shape and enqueue.
- `events.ts`: SQLite `outbox_events` plus in-process handlers; 350ms relay, batch 20, states `PENDING/SENDING/SENT/RETRY/DEAD` (3 attempts), `DEAD` creates `dlq_messages`. `processed_events` provides consumer idempotency. SSE subscriptions are in-memory by topic (`runtime`, `config`, `run:<id>`).
- `agent-runtime.ts`: registers outbox handlers (`wps.inbound.normalized`, `agent.run.requested`, `agent.run.control`, `wps.outbound.commands`, `platform.config.changed`). Creates runs with a fixed release selected by conversation canary bucket, drives Pi `Agent`/`AgentTool`/`beforeToolCall`/`finishTurn`, persists steps/events, pauses writes for approval, and resumes with `pending_state`.
- `release-service.ts`: creates immutable Agent versions/tool policies, validates, snapshots config, creates releases, handles canary/activate/rollback, and writes audit/outbox events.
- `catalog.ts`: local `TOOL_CATALOG` (6 WPS-like mock tools) and `executeMockTool`; `canonicalJson`/`parameterHash` bind approvals to arguments.
- `mcp-cli.ts`: optional real validation (`WPS_MCP_MODE=cli`) that spawns isolated `wps365-cli mcp serve --domains ...` and reads `initialize`/`tools/list`; does not execute real tools yet.
- `auth.ts`: `wp_session` cookie (httpOnly, 8h), CSRF check (`X-CSRF-Token`) for non-GET `/api/v1` requests, permission checks from `packages/contracts`. `requirePermission`, `auditRequest`, and `ApiError` are the standard guards.
- `db.ts`: synchronous `node:sqlite` (`DatabaseSync`, WAL, FK), `all/get/run/transaction` helpers (`BEGIN IMMEDIATE`, non-nestable), `parseJson/json`, prefixed IDs. Schema uses `CREATE TABLE IF NOT EXISTS`; there are no migrations. Seed runs only when `users` is empty.
- API errors use `{ code, message, trace_id, details? }`; request trace IDs come from `x-request-id` or a generated `trace` ID.

### Frontend

- `main.tsx` -> `App.tsx` (`QueryClient`, `BrowserRouter`, `AuthProvider`, `ToastProvider`, `ProtectedRoute`, per-route permission guards).
- `components/AppShell.tsx` renders permission-filtered navigation and polls deployment/overview/approvals.
- `lib/api.ts` calls same-origin `/api/v1/...`; login and `/auth/me` set module-level CSRF token; non-GET requests attach `X-CSRF-Token`; errors throw `ApiClientError`.
- `lib/auth.tsx` owns session/user/permissions and `can()`; `lib/types.ts` duplicates API response types manually (web does **not** import `packages/contracts`).
- Pages use TanStack Query for server state and local `useState` for forms; mutations invalidate query keys; reactive lists poll every 5s; overview/runtime/run detail use `EventSource` SSE streams.
- App/Bot save uses `If-Match`; Agent Studio saves a new immutable version, then validate/test/publish. UI primitives are in `components/ui.tsx`; styling is global `styles.css` (not Tailwind/Radix); ECharts is wrapped by `components/Chart.tsx`.

### Known demo boundaries

These are intentional/local gaps; confirm before treating behavior as production-ready:
- `modelRoute` is loaded but actual inference always uses Pi/faux demo model; tool execution is mock WPS data.
- Skills are appended to the system prompt; Pi plugins are stored/toggled but not executed; quotas/DLP and some feature switches are not enforced.
- `DLQ` replay currently marks messages `REPLAYED` without re-enqueueing. `steer`/`follow_up` input is drained after a run finishes; live steering is incomplete.
- Lease fields exist, but lease expiry/fencing and crash recovery are not fully enforced. `WAITING_INPUT`/`TIMED_OUT` have no writers.
- `beforeToolCall` ignores `approval_rules` details (all writes require approval); `decideApproval` relies on supplied `parameter_hash` when present.
- `rollbackRelease` without an explicit target may choose the highest non-active release rather than the last active release.
- Callback actor fallback and `WPS_ALLOW_UNSIGNED=true` are local conveniences; harden before real deployment.
- `WPS_MCP_MODE=cli` validates tool discovery only; `wps_airpage_search` is not currently mapped in `CLI_TOOL_ALIASES`.

## Key Directories

| Path | Purpose |
|---|---|
| `apps/server/src/` | Fastify API, auth, DB, runtime, outbox, release service, WPS security, mock tools, MCP CLI client |
| `apps/server/src/routes/` | Domain route modules (`auth`, `config`, `agents`, `plugins`, `runs`, `ops`, `webhooks`) |
| `apps/server/test/` | Integration tests (Vitest), currently one platform test file |
| `apps/server/data/` | Local SQLite/uploads runtime data (ignored); delete to reset demo |
| `apps/web/src/pages/` | Console pages grouped by area (overview, agents, releases, plugins, runs, ops, admin) |
| `apps/web/src/components/` | App shell, UI primitives, ECharts wrapper |
| `apps/web/src/lib/` | API client, auth context, formatting/status labels, hand-written types |
| `packages/contracts/src/index.ts` | Shared roles/permissions/tool/API types used by server; not consumed by web |
| `docs/` | Product, backend, frontend design docs plus bundled CLI guide |
| `wps365-cli` | Prebuilt macOS x86_64 CLI artifact; do not rebuild or assume source exists |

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
- `apps/server/src/env.ts` resolves `DATA_DIR`, `webDir` (`../web/dist`), and default CLI path (`../../wps365-cli`) from **process cwd**. Run server scripts from `apps/server` (pnpm filters do this); do not run `node apps/server/dist/index.js` from repo root.
- `.env` is **not loaded automatically**. Export variables in the shell or use `node --env-file`; `.env.example` is a template only.
- Server defaults: `PORT=3001`, `HOST=0.0.0.0`, `DATA_DIR=./data`, `WPS_MCP_MODE=mock`. Relevant vars: `WPS_APP_ID`, `WPS_APP_SECRET`, `WPS_ENCRYPT_KEY`, `WPS_APP_KEY`, `WPS_ALLOW_UNSIGNED`, `WPS365_CLI_PATH`, `DEMO_PASSWORD`, `WPS365_ACCESS_TOKEN`.
- Reset local demo data by stopping the server and removing `apps/server/data/platform.sqlite*` and `apps/server/data/uploads/`; restart reseeds.
- `pnpm build` then `pnpm start` is the production-style static-serving path. Build artifacts (`dist/`) and data are ignored; `apps/web/tsconfig.tsbuildinfo` is generated and currently not ignored.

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
| `apps/server/src/events.ts` | SQLite outbox relay, retry/DLQ, processed-event dedupe, SSE hub |
| `apps/server/src/db.ts` | SQLite schema/access helpers and transaction wrapper |
| `apps/server/src/seed.ts` | Demo users, agent/release, runs, approval, metrics, DLQ, audits |
| `apps/server/src/auth.ts` | Session cookie, CSRF, RBAC, error handler, auth hooks |
| `apps/server/src/security.ts` | Password hashing, WPS HMAC/KSO-1 signing, AES event encryption/decryption |
| `apps/server/src/catalog.ts` | Local curated tool catalog, mock execution, canonical JSON/parameter hash |
| `apps/server/src/mcp-cli.ts` | Isolated `wps365-cli mcp serve` tool-list validation client |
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
- No external services are required for local development: SQLite lives under `apps/server/data/`, uploads under `apps/server/data/uploads/`, and `fauxProvider`/mock tools keep the demo deterministic. Do not assume PostgreSQL/Kafka/Redis/S3/KMS/OIDC are present.
- Vite dev server runs on `5173` and proxies `/api` and `/webhooks` to `127.0.0.1:3001`; the backend static server uses `apps/web/dist` and SPA fallback for non-API/non-webhook GETs.
- The server is cwd-sensitive and does not load `.env`; prefer `pnpm --filter @wps-agent/server ...` scripts or `cd apps/server`.
- `node:sqlite` is synchronous and experimental in the Node version; keep transactions short and never nest `transaction`.
- Optional real MCP discovery: set `WPS_MCP_MODE=cli` and ensure `WPS365_CLI_PATH` points at the bundled binary. The CLI client spawns a temporary config dir and sends `initialize`/`tools/list`; it does not execute business tools.
- Bundled CLI is macOS x86_64; if running on another architecture, use an official matching build. Treat CLI/spec upgrades as controlled changes and regression-test afterward.
- Before changing generated/runtime data, remember `apps/server/data/`, `dist/`, logs, and secrets are not source. Do not commit credentials or runtime artifacts.

## Testing & QA

- Framework: Vitest 3.2.4; `pnpm test` runs `pnpm --filter @wps-agent/server test` (`vitest run`). There is no Vitest config, coverage threshold, web test script, or CI workflow.
- Existing suite `apps/server/test/platform.test.ts` spawns the real server via `tsx src/index.ts` on **hardcoded port 3107** with a temp `DATA_DIR`, `NODE_ENV=test`, and `WPS_ALLOW_UNSIGNED=true`; it polls `/healthz`, logs in as `admin@wps.local / Admin@123`, and uses `request`/`api`/`waitFor`/`waitRun` helpers with cookie + CSRF.
- Current coverage: auth/CSRF, read-only Pi run, write approval pause/resume, release create/validate/test/canary/activate/rollback, signed/encrypted WPS event + challenge, RBAC, and canonical JSON/parameter hash. `afterAll` sends `SIGTERM` and removes temp data (not a full graceful-shutdown assertion).
- Known gaps to account for when extending:
  - `apps/server/tsconfig.json` includes only `src/**/*.ts`, so tests are **not typechecked** by `pnpm typecheck`; run `pnpm test` and, if needed, a direct test typecheck.
  - No negative security tests yet (bad signature, stale timestamp/replay, KSO-1/callback/bot paths, decrypt failure) and no approval tamper/reject/expire cases.
  - No coverage for cancellation, leases/fencing, retries, DLQ replay, SSE, skills/MCP/plugins, secrets rotation, app/bot config conflicts, quotas/model routes, audit export, or static SPA fallback.
  - Fixed port 3107 means parallel/repeated test runs can collide; `DEMO_PASSWORD` override breaks the test login; fixed nonce/time are used in signed-event tests.
- For UI changes, run the actual console and verify the surface; there is currently no automated frontend test stack. `pnpm dev` (or `pnpm build && pnpm start`) plus browser login is the manual check; confirm no console errors and exercise permissions/empty states/error states.
- Standard verification after code changes: `pnpm typecheck`, relevant `pnpm test`, and `pnpm build` (then smoke `pnpm start` when static serving/runtime wiring changed). Do not run the bundled CLI against real WPS credentials or live data; use isolated `WPS365_CONFIG_DIR`/`WPS365_KEYRING_BACKEND=file`/`WPS365_ACCESS_TOKEN=dummy` for probes.
