import type { Role, Permission } from "@wps-agent/contracts";

export interface AuthContext {
  sessionId: string;
  user: {
    id: string;
    email: string;
    name: string;
    role: Role;
    wps_user_id: string | null;
  };
  csrfToken: string;
  permissions: Permission[];
}

export interface RequestMeta {
  traceId: string;
  actorType: "console" | "system" | "wps";
  actorId: string;
  actorName?: string;
}

export interface OutboxEventRow {
  id: string;
  event_id: string;
  topic: string;
  key: string;
  event_type: string;
  payload: string;
  status: string;
  attempts: number;
  created_at: string;
  sent_at: string | null;
  last_error?: string | null;
}

export interface RunRow {
  id: string;
  conversation_id: string;
  agent_version_id: string;
  config_release_id: string;
  status: string;
  priority: string;
  trace_id: string;
  idempotency_key: string;
  lease_owner: string | null;
  lease_epoch: number;
  lease_expires_at: string | null;
  checkpoint_step: number;
  cancel_requested_at: string | null;
  error_code: string | null;
  error_message?: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
  pending_state?: string | null;
}

export interface AgentVersionRow {
  id: string;
  agent_id: string;
  version: number;
  system_prompt: string;
  model_route_id: string;
  tool_policy_id: string;
  limits: string;
  created_by: string | null;
  created_at: string;
  published_at: string | null;
}
