import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import { env } from "./env.js";

export const pool = new Pool({
  connectionString: env.databaseUrl,
  max: 10,
  idleTimeoutMillis: 30_000,
});

const txClient = new AsyncLocalStorage<PoolClient>();

export function now(): string {
  return new Date().toISOString();
}

export function newId(prefix = ""): string {
  const id = randomUUID();
  return prefix ? `${prefix}_${id}` : id;
}

export type SqlParam = string | number | bigint | boolean | null | Uint8Array;

export function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value !== "string") return value as T;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** Converts `?` placeholders to PostgreSQL `$1..$n`, ignoring quoted literals. */
export function toPgSql(sql: string): string {
  let index = 0;
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < sql.length; i += 1) {
    const char = sql[i];
    if (quote) {
      out += char;
      if (char === quote) {
        if (sql[i + 1] === quote) {
          out += sql[i + 1];
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    if (char === "?") {
      index += 1;
      out += `$${index}`;
      continue;
    }
    out += char;
  }
  return out;
}

function executor(): Pool | PoolClient {
  return txClient.getStore() ?? pool;
}

export async function all<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): Promise<T[]> {
  const result = await executor().query<QueryResultRow>(toPgSql(sql), params);
  return result.rows as T[];
}

export async function get<T = Record<string, unknown>>(sql: string, ...params: SqlParam[]): Promise<T | undefined> {
  const result = await executor().query<QueryResultRow>(toPgSql(sql), params);
  return result.rows[0] as T | undefined;
}

export async function run(sql: string, ...params: SqlParam[]): Promise<{ changes: number }> {
  const result = await executor().query(toPgSql(sql), params);
  return { changes: result.rowCount ?? 0 };
}

export async function transaction<T>(fn: () => Promise<T>): Promise<T> {
  const existing = txClient.getStore();
  if (existing) return fn();
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await txClient.run(client, fn);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback error
    }
    throw error;
  } finally {
    client.release();
  }
}

export async function queryRaw<T extends QueryResultRow = Record<string, unknown>>(sql: string): Promise<T[]> {
  const result = await pool.query<T>(sql);
  return result.rows;
}

export async function closeDatabase(): Promise<void> {
  await pool.end();
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    wps_user_id TEXT,
    password_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    last_login_at TEXT,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    csrf_token TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS apps (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    callback_url TEXT NOT NULL,
    secret_ref TEXT NOT NULL,
    encrypt_key_ref TEXT NOT NULL,
    scopes TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    etag INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY,
    app_ref TEXT NOT NULL DEFAULT '',
    bot_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    visibility TEXT NOT NULL DEFAULT 'all',
    default_agent_id TEXT NOT NULL,
    config TEXT NOT NULL DEFAULT '{}',
    config_version INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    etag INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    active_version_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS agent_versions (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    system_prompt TEXT NOT NULL,
    model_route_id TEXT NOT NULL,
    tool_policy_id TEXT NOT NULL,
    limits TEXT NOT NULL DEFAULT '{}',
    created_by TEXT,
    created_at TEXT NOT NULL,
    published_at TEXT,
    UNIQUE (agent_id, version)
  );

  CREATE TABLE IF NOT EXISTS tool_policies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version INTEGER NOT NULL,
    allowlist TEXT NOT NULL DEFAULT '[]',
    denylist TEXT NOT NULL DEFAULT '[]',
    risk_overrides TEXT NOT NULL DEFAULT '{}',
    approval_rules TEXT NOT NULL DEFAULT '{}',
    limits TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    UNIQUE (name, version)
  );

  CREATE TABLE IF NOT EXISTS model_providers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    kind TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    secret_ref TEXT NOT NULL DEFAULT '',
    config TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    UNIQUE (name, version)
  );

  CREATE TABLE IF NOT EXISTS model_routes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    base_url TEXT NOT NULL DEFAULT '',
    fallbacks TEXT NOT NULL DEFAULT '[]',
    limits TEXT NOT NULL DEFAULT '{}',
    dlp_policy TEXT NOT NULL DEFAULT '{}',
    api_key_ref TEXT NOT NULL DEFAULT '',
    api_key_fingerprint TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    created_at TEXT NOT NULL,
    UNIQUE (name, version)
  );

  CREATE TABLE IF NOT EXISTS mcp_servers (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    transport TEXT NOT NULL DEFAULT 'stdio',
    command TEXT NOT NULL DEFAULT '',
    args TEXT NOT NULL DEFAULT '[]',
    url TEXT NOT NULL DEFAULT '',
    env_refs TEXT NOT NULL DEFAULT '{}',
    domains TEXT NOT NULL DEFAULT '[]',
    exposure TEXT NOT NULL DEFAULT 'deferred',
    timeout_ms INTEGER NOT NULL DEFAULT 30000,
    schema_hash TEXT NOT NULL DEFAULT '',
    tools_snapshot TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'ENABLED',
    health TEXT NOT NULL DEFAULT 'HEALTHY',
    last_checked_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (name, version)
  );

  CREATE TABLE IF NOT EXISTS skill_packages (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    manifest TEXT NOT NULL DEFAULT '{}',
    checksum TEXT NOT NULL DEFAULT '',
    source_ref TEXT NOT NULL DEFAULT '',
    size_bytes INTEGER NOT NULL DEFAULT 0,
    scan_status TEXT NOT NULL DEFAULT 'PENDING',
    review_status TEXT NOT NULL DEFAULT 'PENDING',
    status TEXT NOT NULL DEFAULT 'UPLOADED',
    created_by TEXT,
    reviewed_by TEXT,
    reviewed_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (name, version)
  );

  CREATE TABLE IF NOT EXISTS pi_plugins (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    version TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    manifest TEXT NOT NULL DEFAULT '{}',
    checksum TEXT NOT NULL DEFAULT '',
    signature TEXT NOT NULL DEFAULT '',
    trust_level TEXT NOT NULL DEFAULT 'builtin',
    compatibility TEXT NOT NULL DEFAULT 'pi-agent-core 1.11',
    status TEXT NOT NULL DEFAULT 'ENABLED',
    created_by TEXT,
    created_at TEXT NOT NULL,
    UNIQUE (name, version)
  );

  CREATE TABLE IF NOT EXISTS agent_version_mcp (
    agent_version_id TEXT NOT NULL,
    mcp_server_id TEXT NOT NULL,
    PRIMARY KEY (agent_version_id, mcp_server_id)
  );

  CREATE TABLE IF NOT EXISTS agent_version_skills (
    agent_version_id TEXT NOT NULL,
    skill_package_id TEXT NOT NULL,
    PRIMARY KEY (agent_version_id, skill_package_id)
  );

  CREATE TABLE IF NOT EXISTS agent_version_plugins (
    agent_version_id TEXT NOT NULL,
    plugin_id TEXT NOT NULL,
    PRIMARY KEY (agent_version_id, plugin_id)
  );

  CREATE TABLE IF NOT EXISTS config_releases (
    id TEXT PRIMARY KEY,
    release_no INTEGER NOT NULL UNIQUE,
    app_ref TEXT,
    bot_ref TEXT,
    agent_version_id TEXT NOT NULL,
    tool_policy_id TEXT NOT NULL,
    model_route_id TEXT NOT NULL,
    mcp_ids TEXT NOT NULL DEFAULT '[]',
    skill_ids TEXT NOT NULL DEFAULT '[]',
    plugin_ids TEXT NOT NULL DEFAULT '[]',
    app_snapshot TEXT NOT NULL DEFAULT '{}',
    bot_snapshot TEXT NOT NULL DEFAULT '{}',
    content_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'CANDIDATE',
    rollout_percent INTEGER NOT NULL DEFAULT 0,
    notes TEXT NOT NULL DEFAULT '',
    created_by TEXT,
    created_at TEXT NOT NULL,
    activated_at TEXT,
    rolled_back_at TEXT
  );

  CREATE TABLE IF NOT EXISTS deployment_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    active_release_id TEXT,
    canary_release_id TEXT,
    canary_percent INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_deployment_state (
    bot_ref TEXT PRIMARY KEY,
    active_release_id TEXT,
    canary_release_id TEXT,
    canary_percent INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS user_identities (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    wps_user_id TEXT NOT NULL,
    display_name TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'wps_api',
    last_seen_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (app_id, wps_user_id)
  );

  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    chat_type TEXT NOT NULL DEFAULT 'single',
    user_id TEXT,
    scope TEXT NOT NULL DEFAULT 'single',
    conversation_key TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS messages (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    direction TEXT NOT NULL,
    wps_message_id TEXT,
    sender_user_id TEXT,
    content TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    content_hash TEXT NOT NULL DEFAULT '',
    attachments TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS conversation_pending_inputs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    message_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_pending_inputs_conversation ON conversation_pending_inputs (conversation_id, created_at);

  CREATE TABLE IF NOT EXISTS run_inputs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    run_id TEXT,
    message_id TEXT,
    kind TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    created_at TEXT NOT NULL,
    consumed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT NOT NULL,
    agent_version_id TEXT NOT NULL,
    config_release_id TEXT NOT NULL,
    status TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'normal',
    trace_id TEXT NOT NULL,
    idempotency_key TEXT NOT NULL UNIQUE,
    lease_owner TEXT,
    lease_epoch INTEGER NOT NULL DEFAULT 0,
    lease_expires_at TEXT,
    checkpoint_step INTEGER NOT NULL DEFAULT 0,
    cancel_requested_at TEXT,
    error_code TEXT,
    error_message TEXT,
    started_at TEXT,
    finished_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    pending_state TEXT
  );

  CREATE UNIQUE INDEX IF NOT EXISTS uq_runs_active_conversation
    ON runs (conversation_id)
    WHERE status IN ('QUEUED', 'RUNNING', 'WAITING_APPROVAL', 'WAITING_INPUT');
  CREATE INDEX IF NOT EXISTS idx_runs_created ON runs (created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs (status, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_runs_status_lease ON runs (status, lease_expires_at);
  CREATE INDEX IF NOT EXISTS idx_runs_status_updated ON runs (status, updated_at);

  CREATE TABLE IF NOT EXISTS run_steps (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL,
    tool_name TEXT,
    tool_call_id TEXT,
    identity_type TEXT,
    input_hash TEXT,
    input_summary TEXT,
    result_summary TEXT,
    error_code TEXT,
    started_at TEXT,
    finished_at TEXT,
    UNIQUE (run_id, seq)
  );

  CREATE TABLE IF NOT EXISTS run_events (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_run_events_run_seq ON run_events (run_id, seq);

  CREATE TABLE IF NOT EXISTS tool_executions (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    tool_call_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    identity_type TEXT NOT NULL DEFAULT 'app',
    identity_id TEXT,
    parameter_hash TEXT NOT NULL,
    approval_id TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    external_resource_id TEXT,
    attempt INTEGER NOT NULL DEFAULT 1,
    started_at TEXT,
    finished_at TEXT,
    result_ref TEXT,
    UNIQUE (run_id, tool_call_id)
  );

  CREATE TABLE IF NOT EXISTS approvals (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL,
    step_id TEXT NOT NULL,
    tool_execution_id TEXT,
    status TEXT NOT NULL DEFAULT 'PENDING',
    risk_level TEXT NOT NULL DEFAULT 'write',
    tool_name TEXT NOT NULL,
    parameter_summary TEXT NOT NULL DEFAULT '{}',
    parameter_hash TEXT NOT NULL,
    requested_by TEXT,
    expires_at TEXT NOT NULL,
    decided_by TEXT,
    decided_at TEXT,
    reason TEXT,
    created_at TEXT NOT NULL,
    pending_state TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_approvals_pending_run_step
    ON approvals (run_id, step_id)
    WHERE status = 'PENDING';
  CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals (status, created_at DESC);

  CREATE TABLE IF NOT EXISTS outbound_messages (
    id TEXT PRIMARY KEY,
    command_id TEXT NOT NULL UNIQUE,
    app_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    conversation_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'PENDING',
    external_message_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 1,
    last_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );

  CREATE TABLE IF NOT EXISTS inbound_events (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    external_event_id TEXT NOT NULL,
    source TEXT NOT NULL,
    type TEXT NOT NULL,
    conversation_key TEXT,
    actor_user_id TEXT,
    normalized TEXT NOT NULL DEFAULT '{}',
    raw_payload TEXT,
    raw_payload_ref TEXT,
    status TEXT NOT NULL DEFAULT 'RECEIVED',
    received_at TEXT NOT NULL,
    archived_at TEXT,
    UNIQUE (app_id, external_event_id)
  );

  CREATE TABLE IF NOT EXISTS outbox_events (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    key TEXT NOT NULL DEFAULT '',
    event_type TEXT NOT NULL,
    payload TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'PENDING',
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (status, next_attempt_at, id);

  CREATE TABLE IF NOT EXISTS processed_events (
    consumer_group TEXT NOT NULL,
    event_id TEXT NOT NULL,
    processed_at TEXT NOT NULL,
    PRIMARY KEY (consumer_group, event_id)
  );

  CREATE TABLE IF NOT EXISTS idempotency_keys (
    scope TEXT NOT NULL,
    key TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    response_status INTEGER,
    response_body TEXT,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (scope, key)
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id TEXT PRIMARY KEY,
    actor_type TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs (created_at DESC);

  CREATE TABLE IF NOT EXISTS audit_exports (
    id TEXT PRIMARY KEY,
    requester TEXT NOT NULL,
    filter TEXT NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'READY',
    result_json TEXT NOT NULL DEFAULT '[]',
    result_ref TEXT,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS quotas (
    id TEXT PRIMARY KEY,
    scope_type TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    dimension TEXT NOT NULL,
    limit_value INTEGER NOT NULL,
    window_seconds INTEGER NOT NULL DEFAULT 86400,
    updated_at TEXT NOT NULL,
    UNIQUE (scope_type, scope_id, dimension, window_seconds)
  );

  CREATE TABLE IF NOT EXISTS dlq_messages (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    message_key TEXT NOT NULL DEFAULT '',
    payload TEXT NOT NULL DEFAULT '{}',
    error TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'NEW',
    attempts INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    replayed_by TEXT,
    replayed_at TEXT
  );

  CREATE TABLE IF NOT EXISTS secrets (
    name TEXT PRIMARY KEY,
    purpose TEXT NOT NULL,
    fingerprint TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE',
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feature_switches (
    key TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 1,
    reason TEXT NOT NULL DEFAULT '',
    updated_by TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS metric_samples (
    id TEXT PRIMARY KEY,
    metric TEXT NOT NULL,
    ts TEXT NOT NULL,
    value DOUBLE PRECISION NOT NULL,
    labels TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_metric_ts ON metric_samples (metric, ts);
`;

const MIGRATION_SQL = `
  ALTER TABLE apps DROP CONSTRAINT IF EXISTS apps_id_check;
  ALTER TABLE bots DROP CONSTRAINT IF EXISTS bots_id_check;
  ALTER TABLE apps ADD COLUMN IF NOT EXISTS created_at TEXT NOT NULL DEFAULT '';
  ALTER TABLE bots ADD COLUMN IF NOT EXISTS app_ref TEXT NOT NULL DEFAULT '';
  ALTER TABLE bots ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'ACTIVE';
  ALTER TABLE bots ADD COLUMN IF NOT EXISTS created_at TEXT NOT NULL DEFAULT '';
  ALTER TABLE config_releases ADD COLUMN IF NOT EXISTS app_ref TEXT;
  ALTER TABLE config_releases ADD COLUMN IF NOT EXISTS bot_ref TEXT;
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachments TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE conversations ADD COLUMN IF NOT EXISTS user_display_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_display_name TEXT NOT NULL DEFAULT '';
  ALTER TABLE model_routes ADD COLUMN IF NOT EXISTS api_key_ref TEXT NOT NULL DEFAULT '';
  ALTER TABLE model_routes ADD COLUMN IF NOT EXISTS api_key_fingerprint TEXT NOT NULL DEFAULT '';
  CREATE TABLE IF NOT EXISTS bot_deployment_state (
    bot_ref TEXT PRIMARY KEY,
    active_release_id TEXT,
    canary_release_id TEXT,
    canary_percent INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );
  UPDATE apps SET created_at = updated_at WHERE created_at = '';
  UPDATE bots SET created_at = updated_at WHERE created_at = '';
  UPDATE bots
     SET app_ref = (SELECT id FROM apps ORDER BY created_at ASC, id ASC LIMIT 1)
   WHERE app_ref = '';
  UPDATE config_releases r
     SET bot_ref = (SELECT id FROM bots ORDER BY created_at ASC, id ASC LIMIT 1)
   WHERE r.bot_ref IS NULL;
  UPDATE config_releases r
     SET app_ref = (SELECT app_ref FROM bots WHERE bots.id = r.bot_ref)
   WHERE r.bot_ref IS NOT NULL
     AND (r.app_ref IS NULL OR r.app_ref = '');
  INSERT INTO bot_deployment_state (bot_ref, active_release_id, canary_release_id, canary_percent, updated_at)
  SELECT (SELECT id FROM bots ORDER BY created_at ASC, id ASC LIMIT 1),
         d.active_release_id, d.canary_release_id, d.canary_percent, d.updated_at
    FROM deployment_state d
   WHERE d.id = 1
     AND EXISTS (SELECT 1 FROM bots)
     AND NOT EXISTS (SELECT 1 FROM bot_deployment_state)
  ON CONFLICT (bot_ref) DO NOTHING;
  INSERT INTO bots (id, app_ref, bot_id, name, visibility, default_agent_id, config, config_version, status, etag, created_at, updated_at)
  SELECT 'bot_' || substr(md5(a.id), 1, 12), a.id, a.app_id, a.name, 'all',
         (SELECT id FROM agents ORDER BY created_at ASC, id ASC LIMIT 1),
         '{}', 1, a.status, 1, a.created_at, a.updated_at
    FROM apps a
   WHERE NOT EXISTS (SELECT 1 FROM bots b WHERE b.app_ref = a.id)
     AND EXISTS (SELECT 1 FROM agents);
  UPDATE bots b
     SET name = a.name
    FROM apps a
   WHERE b.app_ref = a.id
     AND b.name <> a.name;
  CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_app_ref_unique ON bots(app_ref);
`;

export async function initSchema(): Promise<void> {
  if (env.dbResetOnStart) {
    await pool.query("DROP SCHEMA IF EXISTS public CASCADE");
    await pool.query("CREATE SCHEMA public");
  }
  await pool.query(SCHEMA_SQL);
  await pool.query(MIGRATION_SQL);
}
