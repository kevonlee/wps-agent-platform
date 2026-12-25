export const RUN_STATUS_LABELS: Record<string, string> = {
  QUEUED: "排队中",
  RUNNING: "运行中",
  WAITING_APPROVAL: "等待审批",
  WAITING_INPUT: "等待输入",
  SUCCEEDED: "成功",
  FAILED: "失败",
  CANCELLED: "已取消",
  TIMED_OUT: "超时",
};

export const RELEASE_STATUS_LABELS: Record<string, string> = {
  CANDIDATE: "候选",
  CANARY: "灰度中",
  ACTIVE: "已激活",
  ARCHIVED: "已归档",
};

export const APPROVAL_STATUS_LABELS: Record<string, string> = {
  PENDING: "待审批",
  APPROVED: "已批准",
  REJECTED: "已拒绝",
  EXPIRED: "已过期",
};

export const SKILL_STATUS_LABELS: Record<string, string> = {
  UPLOADED: "已上传",
  ENABLED: "已启用",
  DISABLED: "已停用",
};

export const TOOL_RISK_LABELS: Record<string, string> = {
  read: "只读",
  write: "写入",
  "high-risk": "高风险",
};

export const ROLE_LABELS: Record<string, string> = {
  platform_admin: "平台管理员",
  app_admin: "应用管理员",
  developer: "Agent 开发者",
  ops: "运营人员",
  auditor: "审计员",
};

export function fmtDate(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).format(date);
}

export function fmtDateShort(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
}

export function fmtNumber(value: number | null | undefined, digits = 0): string {
  if (value === null || value === undefined || Number.isNaN(value)) return "—";
  return new Intl.NumberFormat("zh-CN", { maximumFractionDigits: digits }).format(value);
}

export function fmtPercent(value: number | null | undefined): string {
  if (value === null || value === undefined) return "—";
  return `${Math.round(value * 100)}%`;
}

export function statusTone(status: string): "success" | "warning" | "danger" | "info" | "muted" {
  if (["SUCCEEDED", "ACTIVE", "APPROVED", "ENABLED", "HEALTHY", "READY", "PASSED"].includes(status)) return "success";
  if (["RUNNING", "QUEUED", "CANARY", "UPLOADED", "PENDING"].includes(status)) return "info";
  if (["WAITING_APPROVAL", "WAITING_INPUT", "CANDIDATE", "DEGRADED"].includes(status)) return "warning";
  if (["FAILED", "REJECTED", "EXPIRED", "DISABLED", "TIMED_OUT", "CANCELLED"].includes(status)) return "danger";
  return "muted";
}

export function shortId(value: string | null | undefined, length = 10): string {
  if (!value) return "—";
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

export function truncate(value: string, length = 120): string {
  return value.length > length ? `${value.slice(0, length)}…` : value;
}

export function prettyJson(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function hasPermission(permissions: string[] | undefined, permission: string): boolean {
  return Boolean(permissions?.includes(permission));
}
