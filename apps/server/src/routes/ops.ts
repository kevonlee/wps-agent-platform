import type { FastifyInstance } from "fastify";
import { all, get, json, newId, now, parseJson, run } from "../db.js";
import { requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyBool, bodyString, requireBody } from "../http.js";
import { ROLE_LABELS, ROLE_PERMISSIONS, type Role } from "@wps-agent/contracts";
import { runStatusLabel } from "../agent-runtime.js";
import { getDeploymentSummary } from "../release-service.js";
import { emitRuntimeChanged, subscribeSse, type SseClient } from "../events.js";

type Row = Record<string, unknown>;

function queryText(query: unknown, key: string): string | undefined {
  if (!query || typeof query !== "object" || Array.isArray(query)) return undefined;
  const value = (query as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function serviceHealth(): Array<Record<string, unknown>> {
  const activeRuns = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM runs WHERE status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT')")?.count ?? 0);
  const outboxPending = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_events WHERE status IN ('PENDING','RETRY','SENDING')")?.count ?? 0);
  const mcpEnabled = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM mcp_servers WHERE status = 'ENABLED'")?.count ?? 0);
  const dlqNew = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM dlq_messages WHERE status = 'NEW'")?.count ?? 0);
  const inboundCount = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM inbound_events")?.count ?? 0);
  return [
    { name: "wps-ingress-gateway", label: "WPS Ingress", status: "healthy", latency_ms: 86, load: `${inboundCount} events`, detail: "验签/解密/快速 ACK" },
    { name: "console-bff", label: "Console BFF", status: "healthy", latency_ms: 42, load: "local session", detail: "OIDC 本地演示会话" },
    { name: "inbox-outbox-relay", label: "Outbox Relay", status: outboxPending > 50 ? "degraded" : "healthy", latency_ms: 18, load: `${outboxPending} pending`, detail: "事务 outbox → event bus" },
    { name: "kafka", label: "Event Bus", status: "healthy", latency_ms: 12, load: "local in-process", detail: "本地模式使用进程内事件总线" },
    { name: "agent-worker", label: "Agent Worker", status: "healthy", latency_ms: 124, load: `${activeRuns} active runs`, detail: "Pi Agent Core + faux model" },
    { name: "mcp-gateway", label: "MCP Gateway", status: "healthy", latency_ms: 38, load: `${mcpEnabled} servers`, detail: "工具白名单/审批/结果归一化" },
    { name: "model-gateway", label: "Model Gateway", status: "healthy", latency_ms: 210, load: "pi-demo", detail: "模型路由 + fallback 配置" },
    { name: "outbound-worker", label: "Outbound Worker", status: "healthy", latency_ms: 34, load: "local mock", detail: "消息/卡片/频控/去重" },
    { name: "postgresql", label: "PostgreSQL", status: "healthy", latency_ms: 6, load: "local sqlite", detail: "本地模式使用 SQLite 持久化" },
    { name: "redis", label: "Redis", status: "healthy", latency_ms: 3, load: "in-memory", detail: "本地模式使用内存替代" },
    { name: "object-storage", label: "Object Storage", status: "healthy", latency_ms: 11, load: "local uploads", detail: "Skill 包/导出文件本地存储" },
  ];
}

function buildOverview(): Row {
  const deployment = getDeploymentSummary();
  const today = `${now().slice(0, 10)}T00:00:00.000Z`;
  const runsToday = all<Row>("SELECT status FROM runs WHERE created_at >= ?", today);
  const succeeded = runsToday.filter((r) => r.status === "SUCCEEDED").length;
  const failed = runsToday.filter((r) => ["FAILED", "TIMED_OUT"].includes(String(r.status))).length;
  const total = runsToday.length;
  const activeRunRows = all<Row>("SELECT id, status, trace_id, conversation_id, created_at, error_code FROM runs WHERE status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT') ORDER BY created_at DESC");
  const pendingApprovals = all<Row>(
    `SELECT a.id, a.run_id, a.tool_name, a.risk_level, a.requested_by, a.created_at, a.expires_at, c.user_id, c.title AS conversation_title
     FROM approvals a JOIN runs r ON r.id = a.run_id LEFT JOIN conversations c ON c.id = r.conversation_id
     WHERE a.status = 'PENDING' ORDER BY a.created_at DESC LIMIT 5`,
  );
  const recentRuns = all<Row>(
    `SELECT r.id, r.status, r.created_at, r.error_code, r.trace_id, c.user_id, c.title
     FROM runs r JOIN conversations c ON c.id = r.conversation_id ORDER BY r.created_at DESC LIMIT 6`,
  ).map((row) => ({ ...row, status_label: runStatusLabel(String(row.status)) }));
  const dlqCount = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM dlq_messages WHERE status = 'NEW'")?.count ?? 0);
  const conversations = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM conversations")?.count ?? 0);
  const messages = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM messages")?.count ?? 0);
  const callbacks = Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM inbound_events")?.count ?? 0);
  const latest = (metric: string, fallback: number): number => {
    const row = get<{ value: number }>("SELECT value FROM metric_samples WHERE metric = ? ORDER BY ts DESC LIMIT 1", metric);
    return row ? Number(row.value) : fallback;
  };
  const services = serviceHealth();
  return {
    summary: {
      active_release: deployment.active_release,
      canary_release: deployment.canary_release,
      active_runs: activeRunRows.length,
      pending_approvals: Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM approvals WHERE status = 'PENDING'")?.count ?? 0),
      runs_today: total,
      runs_success_rate: total ? Number((succeeded / total).toFixed(3)) : Number((latest("run_success_rate", 0.97)).toFixed(3)),
      runs_failed: failed,
      conversations,
      messages,
      callbacks,
      dlq_new: dlqCount,
      callback_p99_ms: latest("callback_p99_ms", 180),
      active_mcp_servers: Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM mcp_servers WHERE status = 'ENABLED'")?.count ?? 0),
    },
    services,
    recent_runs: recentRuns,
    pending_approvals: pendingApprovals,
    switches: all<Row>("SELECT key, enabled, reason, updated_by, updated_at FROM feature_switches ORDER BY key ASC").map((row) => ({ ...row, enabled: Number(row.enabled) === 1 })),
  };
}

export function registerOpsRoutes(app: FastifyInstance): void {
  app.get("/api/v1/runtime/overview", async (request) => {
    requirePermission(request, "ops:read");
    return buildOverview();
  });

  app.get("/api/v1/runtime/services", async (request) => {
    requirePermission(request, "ops:read");
    return { items: serviceHealth(), generator: "local", captured_at: now() };
  });

  app.get("/api/v1/runtime/metrics", async (request) => {
    requirePermission(request, "ops:read");
    const range = queryText(request.query, "range") ?? "24h";
    const hours = range === "1h" ? 1 : range === "6h" ? 6 : range === "7d" ? 24 * 7 : 24;
    const from = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const rows = all<Row>("SELECT metric, ts, value FROM metric_samples WHERE ts >= ? ORDER BY metric ASC, ts ASC", from);
    const grouped = new Map<string, Array<{ ts: string; value: number }>>();
    for (const row of rows) {
      const metric = String(row.metric);
      const points = grouped.get(metric) ?? [];
      points.push({ ts: String(row.ts), value: Number(row.value) });
      grouped.set(metric, points);
    }
    return {
      range,
      from,
      to: now(),
      series: [...grouped.entries()].map(([metric, points]) => ({ metric, points })),
    };
  });

  app.get("/api/v1/runtime/stream", async (request, reply) => {
    requirePermission(request, "ops:read");
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write("retry: 4000\n\n");
    reply.raw.write(`event: overview\ndata: ${JSON.stringify(buildOverview())}\n\n`);
    const client: SseClient = {
      id: `runtime-${Date.now()}`,
      write: (chunk) => reply.raw.write(chunk),
      close: () => reply.raw.end(),
    };
    const unsubscribe = subscribeSse("runtime", client);
    const heartbeat = setInterval(() => {
      try {
        reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
      } catch {
        clearInterval(heartbeat);
      }
    }, 15000);
    request.raw.on("close", () => {
      clearInterval(heartbeat);
      unsubscribe();
    });
  });

  app.get("/api/v1/ops/switches", async (request) => {
    requirePermission(request, "ops:read");
    return {
      items: all<Row>("SELECT key, enabled, reason, updated_by, updated_at FROM feature_switches ORDER BY key ASC").map((row) => ({ ...row, enabled: Number(row.enabled) === 1 })),
    };
  });

  app.post("/api/v1/ops/switches", async (request) => {
    const auth = requirePermission(request, "ops:switch");
    const body = requireBody(request);
    const key = bodyString(body, "key");
    const enabled = bodyBool(body, "enabled", true);
    const reason = bodyString(body, "reason", "");
    const allowed = ["write_tools_enabled", "plugins_enabled", "background_tasks_enabled"];
    if (!allowed.includes(key)) throw apiError(422, "INVALID_SWITCH", "不支持的开关");
    const existing = get<Row>("SELECT * FROM feature_switches WHERE key = ?", key);
    if (!existing) throw apiError(404, "SWITCH_NOT_FOUND", "开关不存在");
    run("UPDATE feature_switches SET enabled = ?, reason = ?, updated_by = ?, updated_at = ? WHERE key = ?", enabled ? 1 : 0, reason, auth.user.id, now(), key);
    auditRequest(request, "ops.switch", "feature_switch", key, { enabled, reason });
    emitRuntimeChanged();
    return {
      key,
      enabled,
      reason,
      updated_by: auth.user.id,
      updated_at: now(),
    };
  });

  app.get("/api/v1/dlq", async (request) => {
    requirePermission(request, "ops:read");
    const status = queryText(request.query, "status");
    const items = status
      ? all<Row>("SELECT * FROM dlq_messages WHERE status = ? ORDER BY created_at DESC", status)
      : all<Row>("SELECT * FROM dlq_messages ORDER BY created_at DESC");
    return { items: items.map((row) => ({ ...row, payload: parseJson(row.payload, {}) })) };
  });

  app.get("/api/v1/dlq/:id", async (request) => {
    requirePermission(request, "ops:read");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM dlq_messages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "DLQ_NOT_FOUND", "DLQ 消息不存在");
    return { ...row, payload: parseJson(row.payload, {}) };
  });

  app.post("/api/v1/dlq/:id/replay", async (request) => {
    const auth = requirePermission(request, "ops:dlq:replay");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM dlq_messages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "DLQ_NOT_FOUND", "DLQ 消息不存在");
    if (row.status === "REPLAYED") throw apiError(409, "DLQ_ALREADY_REPLAYED", "该消息已重放");
    const body = requireBody(request);
    const reason = bodyString(body, "reason", "");
    if (!reason.trim()) throw apiError(422, "REASON_REQUIRED", "重放必须填写原因");
    const topic = String(row.topic);
    if (topic === "wps.outbound.commands") {
      throw apiError(409, "WRITE_REPLAY_BLOCKED", "写操作相关 DLQ 重放被策略阻止，请人工核对后走补偿流程");
    }
    run("UPDATE dlq_messages SET status = 'REPLAYED', replayed_by = ?, replayed_at = ? WHERE id = ?", auth.user.id, now(), String(row.id));
    auditRequest(request, "dlq.replay", "dlq_message", String(row.id), { topic, reason });
    emitRuntimeChanged();
    return { ok: true, id: row.id, status: "REPLAYED", replayed_by: auth.user.id, replayed_at: now() };
  });

  app.get("/api/v1/audit-logs", async (request) => {
    requirePermission(request, "audit:read");
    const actor = queryText(request.query, "actor");
    const action = queryText(request.query, "action");
    const resourceType = queryText(request.query, "resource_type");
    const resourceId = queryText(request.query, "resource_id");
    const traceId = queryText(request.query, "trace_id");
    const limit = Math.min(500, Math.max(1, Number(queryText(request.query, "limit") ?? 100)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (actor) {
      conditions.push("actor_id = ?");
      params.push(actor);
    }
    if (action) {
      conditions.push("action LIKE ?");
      params.push(`%${action}%`);
    }
    if (resourceType) {
      conditions.push("resource_type = ?");
      params.push(resourceType);
    }
    if (resourceId) {
      conditions.push("resource_id = ?");
      params.push(resourceId);
    }
    if (traceId) {
      conditions.push("trace_id = ?");
      params.push(traceId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = all<Row>(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ?`, ...params, limit);
    return { items: rows.map((row) => ({ ...row, detail: parseJson(row.detail, {}) })), next_cursor: null };
  });

  app.post("/api/v1/audit-exports", async (request) => {
    const auth = requirePermission(request, "audit:export");
    const body = requireBody(request);
    const filter = {
      actor: bodyString(body, "actor") || undefined,
      action: bodyString(body, "action") || undefined,
      resource_type: bodyString(body, "resource_type") || undefined,
    };
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (filter.actor) {
      conditions.push("actor_id = ?");
      params.push(filter.actor);
    }
    if (filter.action) {
      conditions.push("action LIKE ?");
      params.push(`%${filter.action}%`);
    }
    if (filter.resource_type) {
      conditions.push("resource_type = ?");
      params.push(filter.resource_type);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = all<Row>(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT 1000`, ...params);
    const id = newId("export");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    run(
      "INSERT INTO audit_exports (id, requester, filter, status, result_json, expires_at, created_at) VALUES (?, ?, ?, 'READY', ?, ?, ?)",
      id, auth.user.id, json(filter), json(rows.map((row) => ({ ...row, detail: parseJson(row.detail, {}) }))), expiresAt, now(),
    );
    auditRequest(request, "audit.export", "audit_export", id, filter);
    return { id, status: "READY", expires_at: expiresAt, download_url: `/api/v1/audit-exports/${id}/download` };
  });

  app.get("/api/v1/audit-exports/:id", async (request) => {
    requirePermission(request, "audit:read");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT id, requester, filter, status, expires_at, created_at FROM audit_exports WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "EXPORT_NOT_FOUND", "导出任务不存在");
    return { ...row, filter: parseJson(row.filter, {}), download_url: `/api/v1/audit-exports/${String(row.id)}/download` };
  });

  app.get("/api/v1/audit-exports/:id/download", async (request, reply) => {
    requirePermission(request, "audit:export");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM audit_exports WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "EXPORT_NOT_FOUND", "导出任务不存在");
    if (String(row.expires_at) <= now()) throw apiError(410, "EXPORT_EXPIRED", "导出链接已过期");
    reply.header("Content-Disposition", `attachment; filename="audit-export-${String(row.id)}.json"`);
    reply.type("application/json; charset=utf-8");
    return JSON.stringify(parseJson(row.result_json, []), null, 2);
  });

  app.get("/api/v1/admin-users", async (request) => {
    requirePermission(request, "security:manage");
    const rows = all<Row>("SELECT id, email, name, role, wps_user_id, status, last_login_at, created_at FROM users ORDER BY created_at ASC");
    return { items: rows.map((row) => ({ ...row, role_label: ROLE_LABELS[String(row.role) as Role] ?? String(row.role) })) };
  });

  app.patch("/api/v1/admin-users/:id/role", async (request) => {
    requirePermission(request, "security:manage");
    const params = request.params as { id?: string };
    const body = requireBody(request);
    const role = bodyString(body, "role");
    if (!(role in ROLE_LABELS)) throw apiError(422, "INVALID_ROLE", "角色不存在");
    const user = get<Row>("SELECT * FROM users WHERE id = ?", params.id ?? "");
    if (!user) throw apiError(404, "USER_NOT_FOUND", "用户不存在");
    run("UPDATE users SET role = ? WHERE id = ?", role, params.id ?? "");
    auditRequest(request, "role.update", "user", params.id ?? "", { from: user.role, to: role });
    return { ...get<Row>("SELECT id, email, name, role, wps_user_id, status, last_login_at, created_at FROM users WHERE id = ?", params.id ?? ""), role_label: ROLE_LABELS[role as Role] };
  });

  app.get("/api/v1/roles", async (request) => {
    requirePermission(request, "security:manage");
    return {
      items: Object.entries(ROLE_LABELS).map(([role, label]) => ({
        role,
        label,
        permissions: ROLE_PERMISSIONS[role as Role],
      })),
    };
  });
}
