export interface AuthUser {
  id: string;
  email: string;
  name: string;
  role: string;
  wps_user_id: string | null;
  permissions: string[];
  csrf_token: string;
}

export interface DeploymentSummary {
  state: {
    active_release_id: string | null;
    canary_release_id: string | null;
    canary_percent: number;
    updated_at: string | null;
  };
  active_release: ReleaseDetail | null;
  canary_release: ReleaseDetail | null;
  app: AppConfig | null;
  bot: BotConfig | null;
  active_runs: number;
}

export interface AppConfig {
  id: string;
  app_id: string;
  name: string;
  callback_url: string;
  secret_ref: string;
  encrypt_key_ref: string;
  scopes: string[];
  status: string;
  etag: number;
  updated_at: string;
}

export interface BotConfig {
  id: string;
  bot_id: string;
  name: string;
  visibility: string;
  default_agent_id: string;
  config: Record<string, unknown>;
  config_version: number;
  etag: number;
  updated_at: string;
}

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  domain: string;
  risk: "read" | "write" | "high-risk";
  identity: "app" | "delegated";
  parameters: Record<string, unknown>;
}

export interface AgentVersion {
  id: string;
  agent_id: string;
  version: number;
  system_prompt: string;
  model_route_id: string;
  tool_policy_id: string;
  limits: Record<string, unknown>;
  created_by: string | null;
  created_at: string;
  published_at: string | null;
}

export interface AgentSummary {
  id: string;
  name: string;
  description: string;
  status: string;
  active_version_id: string | null;
  versions_count: number;
  active_version: AgentVersion | null;
}

export interface AgentDetail {
  agent: AgentSummary;
  versions: AgentVersion[];
  current_version: AgentVersion | null;
  bindings: {
    mcp_server_ids: string[];
    skill_ids: string[];
    plugin_ids: string[];
  };
  catalog: {
    tools: ToolDefinition[];
    model_routes: Array<Record<string, unknown>>;
    mcp_servers: Array<Record<string, unknown>>;
    skills: Array<Record<string, unknown>>;
    plugins: Array<Record<string, unknown>>;
  };
}

export interface ReleaseDetail {
  id: string;
  release_no: number;
  status: string;
  rollout_percent: number;
  agent_version_id: string;
  tool_policy_id: string;
  model_route_id: string;
  mcp_ids: string[];
  skill_ids: string[];
  plugin_ids: string[];
  content_hash: string;
  notes: string;
  created_by: string | null;
  created_at: string;
  activated_at: string | null;
  rolled_back_at: string | null;
  is_active?: boolean;
  is_canary?: boolean;
  agent_version?: AgentVersion | null;
  tool_policy?: Record<string, unknown>;
  model_route?: Record<string, unknown>;
  validation?: { ok: boolean; checks: Array<{ name: string; ok: boolean; message: string }> };
  diff?: Array<{ field: string; from: unknown; to: unknown }>;
  app_snapshot?: Record<string, unknown>;
  bot_snapshot?: Record<string, unknown>;
}

export interface ReleaseListItem {
  id: string;
  release_no: number;
  status: string;
  rollout_percent: number;
  agent_version_id: string;
  model_route_id: string;
  mcp_ids: string[];
  skill_ids: string[];
  plugin_ids: string[];
  content_hash: string;
  notes: string;
  created_by: string | null;
  created_at: string;
  activated_at: string | null;
  rolled_back_at: string | null;
  is_active: boolean;
  is_canary: boolean;
}

export interface McpServer {
  id: string;
  name: string;
  version: string;
  transport: string;
  command: string;
  args: unknown[];
  url: string;
  env_refs: Record<string, unknown>;
  domains: string[];
  exposure: string;
  timeout_ms: number;
  schema_hash: string;
  tools_snapshot: ToolDefinition[];
  tool_count?: number;
  status: string;
  health: string;
  last_checked_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SkillPackage {
  id: string;
  name: string;
  version: string;
  description: string;
  manifest: Record<string, unknown>;
  checksum: string;
  source_ref: string;
  size_bytes: number;
  scan_status: string;
  review_status: string;
  status: string;
  created_by: string | null;
  reviewed_by: string | null;
  created_at: string;
  used_by_releases?: number;
}

export interface PiPlugin {
  id: string;
  name: string;
  version: string;
  description: string;
  manifest: Record<string, unknown>;
  checksum: string;
  signature: string;
  trust_level: string;
  compatibility: string;
  status: string;
  created_by: string | null;
  created_at: string;
}

export interface Conversation {
  id: string;
  app_id: string;
  bot_id: string;
  chat_id: string;
  chat_type: string;
  user_id: string | null;
  scope: string;
  conversation_key: string;
  title: string;
  created_at: string;
  updated_at: string;
  message_count?: number;
  latest_run_status?: string | null;
  latest_run_id?: string | null;
}

export interface RunSummary {
  id: string;
  conversation_id: string;
  agent_version_id: string;
  config_release_id: string;
  status: string;
  status_label?: string;
  trace_id: string;
  started_at: string | null;
  finished_at: string | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  user_id?: string | null;
  chat_id?: string | null;
  chat_type?: string | null;
  title?: string | null;
  step_count?: number;
  pending_approvals?: number;
}

export interface RunDetail {
  run: {
    id: string;
    status: string;
    status_label: string;
    conversation_id: string;
    agent_version_id: string;
    config_release_id: string;
    release_no: number | null;
    trace_id: string;
    started_at: string | null;
    finished_at: string | null;
    created_at: string;
    error_code: string | null;
    error_message: string | null;
    cancel_requested_at: string | null;
    checkpoint_step: number;
  };
  conversation: {
    id: string;
    chat_id: string;
    chat_type: string;
    user_id: string | null;
    title: string;
  } | null;
  steps: Array<Record<string, unknown>>;
  events: Array<{ id: string; seq: number; type: string; payload: Record<string, unknown>; created_at: string }>;
  tool_executions: Array<Record<string, unknown>>;
  approvals: Array<Approval & { parameter_summary: Record<string, unknown> }>;
}

export interface Approval {
  id: string;
  run_id: string;
  step_id: string;
  tool_execution_id: string | null;
  status: string;
  risk_level: string;
  tool_name: string;
  parameter_summary: Record<string, unknown>;
  parameter_hash: string;
  requested_by: string | null;
  expires_at: string;
  decided_by: string | null;
  decided_at: string | null;
  reason: string | null;
  created_at: string;
  run_status?: string;
  trace_id?: string;
  conversation_id?: string;
  user_id?: string | null;
  conversation_title?: string | null;
}

export interface RuntimeOverview {
  summary: {
    active_release: ReleaseDetail | null;
    canary_release: ReleaseDetail | null;
    active_runs: number;
    pending_approvals: number;
    runs_today: number;
    runs_success_rate: number;
    runs_failed: number;
    conversations: number;
    messages: number;
    callbacks: number;
    dlq_new: number;
    callback_p99_ms: number;
    active_mcp_servers: number;
  };
  services: ServiceHealth[];
  recent_runs: Array<Record<string, unknown>>;
  pending_approvals: Array<Record<string, unknown>>;
  switches: FeatureSwitch[];
}

export interface ServiceHealth {
  name: string;
  label: string;
  status: string;
  latency_ms: number;
  load: string;
  detail: string;
}

export interface FeatureSwitch {
  key: string;
  enabled: boolean;
  reason: string;
  updated_by: string | null;
  updated_at: string;
}

export interface MetricsResponse {
  range: string;
  from: string;
  to: string;
  series: Array<{ metric: string; points: Array<{ ts: string; value: number }> }>;
}

export interface ApprovalListResponse {
  items: Approval[];
  next_cursor: string | null;
}

export interface AuditLog {
  id: string;
  actor_type: string;
  actor_id: string;
  action: string;
  resource_type: string;
  resource_id: string;
  trace_id: string;
  detail: Record<string, unknown>;
  created_at: string;
}

export interface DlqMessage {
  id: string;
  topic: string;
  message_key: string;
  payload: Record<string, unknown>;
  error: string;
  status: string;
  attempts: number;
  created_at: string;
  replayed_by?: string | null;
  replayed_at?: string | null;
}

export interface ModelRoute {
  id: string;
  name: string;
  version: number;
  provider: string;
  model: string;
  base_url: string;
  fallbacks: unknown[];
  limits: Record<string, unknown>;
  dlp_policy: Record<string, unknown>;
  status: string;
  created_at: string;
  used_by_releases?: number;
}

export interface Quota {
  id: string;
  scope_type: string;
  scope_id: string;
  dimension: string;
  limit_value: number;
  window_seconds: number;
  updated_at: string;
}

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: string;
  role_label: string;
  wps_user_id: string | null;
  status: string;
  last_login_at: string | null;
  created_at: string;
}

export interface SecretMeta {
  name: string;
  purpose: string;
  fingerprint: string;
  status: string;
  updated_at: string;
}

export interface SimulationResult {
  run_id: string | null;
  conversation_id: string | null;
  event_id: string;
}
