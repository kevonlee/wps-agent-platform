export type Role =
  | "platform_admin"
  | "app_admin"
  | "developer"
  | "ops"
  | "auditor";

export type Permission =
  | "deployment:read"
  | "app:read"
  | "app:write"
  | "bot:read"
  | "bot:write"
  | "agent:read"
  | "agent:write"
  | "agent:test"
  | "release:read"
  | "release:publish"
  | "release:rollback"
  | "plugin:read"
  | "plugin:manage"
  | "plugin:approve"
  | "run:read"
  | "run:cancel"
  | "run:retry"
  | "approval:read"
  | "approval:decide"
  | "ops:read"
  | "ops:dlq:replay"
  | "ops:switch"
  | "audit:read"
  | "audit:export"
  | "model:read"
  | "model:write"
  | "quota:write"
  | "security:manage";

export const ROLE_PERMISSIONS: Record<Role, Permission[]> = {
  platform_admin: [
    "deployment:read",
    "app:read", "app:write",
    "bot:read", "bot:write",
    "agent:read", "agent:write", "agent:test",
    "release:read", "release:publish", "release:rollback",
    "plugin:read", "plugin:manage", "plugin:approve",
    "run:read", "run:cancel", "run:retry",
    "approval:read", "approval:decide",
    "ops:read", "ops:dlq:replay", "ops:switch",
    "audit:read", "audit:export",
    "model:read", "model:write", "quota:write",
    "security:manage",
  ],
  app_admin: [
    "deployment:read",
    "app:read", "app:write",
    "bot:read", "bot:write",
    "agent:read", "agent:write", "agent:test",
    "release:read", "release:publish", "release:rollback",
    "plugin:read", "plugin:manage",
    "run:read", "run:cancel",
    "approval:read", "approval:decide",
    "ops:read",
    "audit:read",
    "model:read", "quota:write",
  ],
  developer: [
    "deployment:read",
    "app:read", "bot:read",
    "agent:read", "agent:write", "agent:test",
    "release:read",
    "plugin:read",
    "run:read", "run:cancel",
    "approval:read",
    "model:read",
  ],
  ops: [
    "deployment:read",
    "app:read", "bot:read",
    "agent:read",
    "release:read",
    "plugin:read",
    "run:read", "run:cancel",
    "approval:read", "approval:decide",
    "ops:read", "ops:dlq:replay", "ops:switch",
    "audit:read",
    "model:read",
  ],
  auditor: [
    "deployment:read",
    "app:read", "bot:read",
    "agent:read",
    "release:read",
    "plugin:read",
    "run:read",
    "approval:read",
    "ops:read",
    "audit:read", "audit:export",
    "model:read",
  ],
};

export const ROLE_LABELS: Record<Role, string> = {
  platform_admin: "平台管理员",
  app_admin: "应用管理员",
  developer: "Agent 开发者",
  ops: "运营人员",
  auditor: "审计员",
};

export type RunStatus =
  | "QUEUED"
  | "RUNNING"
  | "WAITING_APPROVAL"
  | "WAITING_INPUT"
  | "SUCCEEDED"
  | "FAILED"
  | "CANCELLED"
  | "TIMED_OUT";

export type ToolRisk = "read" | "write" | "high-risk";

export interface ToolDefinition {
  name: string;
  label: string;
  description: string;
  domain: string;
  risk: ToolRisk;
  identity: "app" | "delegated";
  parameters: Record<string, unknown>;
}

export interface ApiErrorBody {
  code: string;
  message: string;
  trace_id?: string;
  details?: unknown;
}

export interface Paginated<T> {
  items: T[];
  next_cursor: string | null;
}

export const PERMISSIONS = {
  deploymentRead: "deployment:read" as const,
  appRead: "app:read" as const,
  appWrite: "app:write" as const,
  botRead: "bot:read" as const,
  botWrite: "bot:write" as const,
  agentRead: "agent:read" as const,
  agentWrite: "agent:write" as const,
  agentTest: "agent:test" as const,
  releaseRead: "release:read" as const,
  releasePublish: "release:publish" as const,
  releaseRollback: "release:rollback" as const,
  pluginRead: "plugin:read" as const,
  pluginManage: "plugin:manage" as const,
  pluginApprove: "plugin:approve" as const,
  runRead: "run:read" as const,
  runCancel: "run:cancel" as const,
  runRetry: "run:retry" as const,
  approvalRead: "approval:read" as const,
  approvalDecide: "approval:decide" as const,
  opsRead: "ops:read" as const,
  dlqReplay: "ops:dlq:replay" as const,
  opsSwitch: "ops:switch" as const,
  auditRead: "audit:read" as const,
  auditExport: "audit:export" as const,
  modelRead: "model:read" as const,
  modelWrite: "model:write" as const,
  quotaWrite: "quota:write" as const,
  securityManage: "security:manage" as const,
};
