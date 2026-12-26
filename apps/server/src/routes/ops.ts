import type { FastifyInstance } from "fastify";
import { all, get, json, newId, now, parseJson, run } from "../db.js";
import { requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyBool, bodyString, requireBody } from "../http.js";
import { ROLE_LABELS, ROLE_PERMISSIONS, type Role } from "@wps-agent/contracts";
import { runStatusLabel } from "../agent-runtime.js";
import { getDeploymentSummary } from "../release-service.js";
import { emitRuntimeChanged, enqueueOutbox, subscribeSse, type SseClient } from "../events.js";
import { redisHealth } from "../redis.js";
import { kafkaHealth } from "../kafka.js";
import { storageHealth, putObject, getObjectText, keyFromRef } from "../storage.js";
import { vaultHealth } from "../vault.js";
import { modelHealth } from "../model.js";
import { listCliMcpTools } from "../mcp-cli.js";

type Row = Record<string, unknown>;
type HealthItem = { ok: boolean; latency_ms: number; detail: string };

let healthCache: { at: number; items: Array<Record<string, unknown>> } | null = null;

function queryText(query: unknown, key: string): string | undefined {
  if (!query || typeof query !== "object" || Array.isArray(query)) return undefined;
  const value = (query as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function probeDatabase(): Promise<HealthItem> {
  const started = Date.now();
  try {
    await get("SELECT 1 AS ok");
    return { ok: true, latency_ms: Date.now() - started, detail: "SELECT 1" };
  } catch (error) {
    return { ok: false, latency_ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function probeMcp(): Promise<HealthItem> {
  const started = Date.now();
  const result = await listCliMcpTools([], 8000);
  return {
    ok: result.ok,
    latency_ms: Date.now() - started,
    detail: result.ok ? `${result.tools.length} tools` : result.error ?? "unavailable",
  };
}

async function serviceHealth(): Promise<Array<Record<string, unknown>>> {
  if (healthCache && Date.now() - healthCache.at < 10_000) return healthCache.items;
  const [
    database,
    redis,
    kafka,
    storage,
    vault,
    model,
    mcp,
    activeRunCount,
    outboxPending,
    mcpEnabled,
    dlqNew,
    inboundCount,
  ] = await Promise.all([
    probeDatabase(),
    redisHealth(),
    kafkaHealth(),
    storageHealth(),
    vaultHealth(),
    modelHealth(),
    probeMcp(),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM runs WHERE status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT')"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM outbox_events WHERE status IN ('PENDING','RETRY','SENDING')"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM mcp_servers WHERE status = 'ENABLED'"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM dlq_messages WHERE status = 'NEW'"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM inbound_events"),
  ]);

  const statusOf = (item: HealthItem): string => item.ok ? "healthy" : "unhealthy";
  const items: Array<Record<string, unknown>> = [
    { name: "wps-ingress-gateway", label: "WPS Ingress", status: "healthy", latency_ms: 0, load: `${Number(inboundCount?.count ?? 0)} events`, detail: "验签/解密/快速 ACK" },
    { name: "console-bff", label: "Console BFF", status: "healthy", latency_ms: 0, load: "cookie session", detail: "控制台 API + SSE" },
    { name: "inbox-outbox-relay", label: "Outbox Relay", status: Number(outboxPending?.count ?? 0) > 50 ? "degraded" : "healthy", latency_ms: 0, load: `${Number(outboxPending?.count ?? 0)} pending`, detail: "事务 outbox → Kafka" },
    { name: "kafka", label: "Kafka / Redpanda", status: statusOf(kafka), latency_ms: kafka.latency_ms, load: kafka.ok ? `${kafka.detail}` : "error", detail: kafka.ok ? "Kafka API 正常" : kafka.detail },
    { name: "agent-worker", label: "Agent Worker", status: "healthy", latency_ms: 0, load: `${Number(activeRunCount?.count ?? 0)} active runs`, detail: "Pi Agent Core + 真实模型网关" },
    { name: "mcp-gateway", label: "MCP Gateway", status: statusOf(mcp), latency_ms: mcp.latency_ms, load: `${Number(mcpEnabled?.count ?? 0)} servers / ${mcp.detail}`, detail: mcp.ok ? "wps365-cli mcp serve" : mcp.detail },
    { name: "model-gateway", label: "Model Gateway", status: statusOf(model), latency_ms: model.latency_ms, load: model.ok ? "connected" : "error", detail: model.ok ? model.detail : model.detail },
    { name: "outbound-worker", label: "Outbound Worker", status: "healthy", latency_ms: 0, load: `${Number(dlqNew?.count ?? 0)} dlq`, detail: "wps365-cli 发送与重试" },
    { name: "postgresql", label: "PostgreSQL", status: statusOf(database), latency_ms: database.latency_ms, load: database.ok ? "connected" : "error", detail: database.ok ? "PostgreSQL 16" : database.detail },
    { name: "redis", label: "Redis", status: statusOf(redis), latency_ms: redis.latency_ms, load: redis.ok ? "connected" : "error", detail: redis.ok ? "锁/限流/缓存" : redis.detail },
    { name: "object-storage", label: "MinIO / S3", status: statusOf(storage), latency_ms: storage.latency_ms, load: storage.ok ? storage.detail : "error", detail: storage.ok ? "对象存储正常" : storage.detail },
    { name: "vault", label: "Vault", status: statusOf(vault), latency_ms: vault.latency_ms, load: vault.ok ? "sealed=false" : "error", detail: vault.ok ? vault.detail : vault.detail },
  ];
  healthCache = { at: Date.now(), items };
  return items;
}

async function buildOverview(): Promise<Row> {
  const deployment = await getDeploymentSummary();
  const today = `${now().slice(0, 10)}T00:00:00.000Z`;
  const [
    runsToday,
    activeRunRows,
    pendingApprovals,
    recentRunsRaw,
    dlqCount,
    conversations,
    messages,
    callbacks,
    pendingApprovalCount,
    activeMcpServers,
    switches,
    services,
  ] = await Promise.all([
    all<Row>("SELECT status FROM runs WHERE created_at >= ?", today),
    all<Row>("SELECT id, status, trace_id, conversation_id, created_at, error_code FROM runs WHERE status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT') ORDER BY created_at DESC"),
    all<Row>(
      `SELECT a.id, a.run_id, a.tool_name, a.risk_level, a.requested_by, a.created_at, a.expires_at, c.user_id, c.user_display_name, c.title AS conversation_title
       FROM approvals a JOIN runs r ON r.id = a.run_id LEFT JOIN conversations c ON c.id = r.conversation_id
       WHERE a.status = 'PENDING' ORDER BY a.created_at DESC LIMIT 5`,
    ),
    all<Row>(
      `SELECT r.id, r.status, r.created_at, r.error_code, r.trace_id, c.user_id, c.user_display_name, c.title
       FROM runs r JOIN conversations c ON c.id = r.conversation_id ORDER BY r.created_at DESC LIMIT 6`,
    ),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM dlq_messages WHERE status = 'NEW'"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM conversations"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM messages"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM inbound_events"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM approvals WHERE status = 'PENDING'"),
    get<{ count: number }>("SELECT COUNT(*) AS count FROM mcp_servers WHERE status = 'ENABLED'"),
    all<Row>("SELECT key, enabled, reason, updated_by, updated_at FROM feature_switches ORDER BY key ASC"),
    serviceHealth(),
  ]);
  const succeeded = runsToday.filter((r) => r.status === "SUCCEEDED").length;
  const failed = runsToday.filter((r) => ["FAILED", "TIMED_OUT"].includes(String(r.status))).length;
  const total = runsToday.length;
  const metricRow = await get<{ value: number }>("SELECT value FROM metric_samples WHERE metric = ? ORDER BY ts DESC LIMIT 1", "callback_p99_ms");
  const latestCallback = metricRow ? Number(metricRow.value) : 0;
  return {
    summary: {
      active_release: deployment.active_release,
      canary_release: deployment.canary_release,
      active_runs: activeRunRows.length,
      pending_approvals: Number(pendingApprovalCount?.count ?? 0),
      runs_today: total,
      runs_success_rate: total ? Number((succeeded / total).toFixed(3)) : 0,
      runs_failed: failed,
      conversations: Number(conversations?.count ?? 0),
      messages: Number(messages?.count ?? 0),
      callbacks: Number(callbacks?.count ?? 0),
      dlq_new: Number(dlqCount?.count ?? 0),
      callback_p99_ms: latestCallback,
      active_mcp_servers: Number(activeMcpServers?.count ?? 0),
    },
    services,
    recent_runs: recentRunsRaw.map((row) => ({ ...row, status_label: runStatusLabel(String(row.status)) })),
    pending_approvals: pendingApprovals,
    switches: switches.map((row) => ({ ...row, enabled: Number(row.enabled) === 1 })),
  };
}

export function registerOpsRoutes(app: FastifyInstance): void {
  app.get("/api/v1/runtime/overview", async (request) => {
    requirePermission(request, "ops:read");
    return buildOverview();
  });

  app.get("/api/v1/runtime/services", async (request) => {
    requirePermission(request, "ops:read");
    healthCache = null;
    return { items: await serviceHealth(), generator: "real", captured_at: now() };
  });

  app.get("/api/v1/runtime/metrics", async (request) => {
    requirePermission(request, "ops:read");
    const range = queryText(request.query, "range") ?? "24h";
    const hours = range === "1h" ? 1 : range === "6h" ? 6 : range === "7d" ? 24 * 7 : 24;
    const from = new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
    const rows = await all<Row>("SELECT metric, ts, value FROM metric_samples WHERE ts >= ? ORDER BY metric ASC, ts ASC", from);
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
    const initial = await buildOverview();
    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write("retry: 4000\n\n");
    reply.raw.write(`event: overview\ndata: ${JSON.stringify(initial)}\n\n`);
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
    const rows = await all<Row>("SELECT key, enabled, reason, updated_by, updated_at FROM feature_switches ORDER BY key ASC");
    return { items: rows.map((row) => ({ ...row, enabled: Number(row.enabled) === 1 })) };
  });

  app.post("/api/v1/ops/switches", async (request) => {
    const auth = requirePermission(request, "ops:switch");
    const body = requireBody(request);
    const key = bodyString(body, "key");
    const enabled = bodyBool(body, "enabled", true);
    const reason = bodyString(body, "reason", "");
    const allowed = ["write_tools_enabled", "plugins_enabled", "background_tasks_enabled"];
    if (!allowed.includes(key)) throw apiError(422, "INVALID_SWITCH", "不支持的开关");
    const existing = await get<Row>("SELECT * FROM feature_switches WHERE key = ?", key);
    if (!existing) throw apiError(404, "SWITCH_NOT_FOUND", "开关不存在");
    const updatedAt = now();
    await run("UPDATE feature_switches SET enabled = ?, reason = ?, updated_by = ?, updated_at = ? WHERE key = ?", enabled ? 1 : 0, reason, auth.user.id, updatedAt, key);
    await auditRequest(request, "ops.switch", "feature_switch", key, { enabled, reason });
    emitRuntimeChanged();
    return { key, enabled, reason, updated_by: auth.user.id, updated_at: updatedAt };
  });

  app.get("/api/v1/dlq", async (request) => {
    requirePermission(request, "ops:read");
    const status = queryText(request.query, "status");
    const items = status
      ? await all<Row>("SELECT * FROM dlq_messages WHERE status = ? ORDER BY created_at DESC", status)
      : await all<Row>("SELECT * FROM dlq_messages ORDER BY created_at DESC");
    return { items: items.map((row) => ({ ...row, payload: parseJson(row.payload, {}) })) };
  });

  app.get("/api/v1/dlq/:id", async (request) => {
    requirePermission(request, "ops:read");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM dlq_messages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "DLQ_NOT_FOUND", "DLQ 消息不存在");
    return { ...row, payload: parseJson(row.payload, {}) };
  });

  app.post("/api/v1/dlq/:id/replay", async (request) => {
    const auth = requirePermission(request, "ops:dlq:replay");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM dlq_messages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "DLQ_NOT_FOUND", "DLQ 消息不存在");
    if (row.status === "REPLAYED") throw apiError(409, "DLQ_ALREADY_REPLAYED", "该消息已重放");
    const body = requireBody(request);
    const reason = bodyString(body, "reason", "");
    if (!reason.trim()) throw apiError(422, "REASON_REQUIRED", "重放必须填写原因");
    const topic = String(row.topic);
    if (topic === "wps.outbound.commands") {
      throw apiError(409, "WRITE_REPLAY_BLOCKED", "写操作相关 DLQ 重放被策略阻止，请人工核对后走补偿流程");
    }
    const payload = parseJson<Record<string, unknown>>(row.payload, {});
    await enqueueOutbox({
      topic,
      eventType: `${topic}.dlq_replay`,
      key: String(row.message_key ?? ""),
      payload: payload.payload && typeof payload.payload === "object" ? payload.payload as Record<string, unknown> : payload,
    });
    const replayedAt = now();
    await run("UPDATE dlq_messages SET status = 'REPLAYED', replayed_by = ?, replayed_at = ? WHERE id = ?", auth.user.id, replayedAt, String(row.id));
    await auditRequest(request, "dlq.replay", "dlq_message", String(row.id), { topic, reason });
    emitRuntimeChanged();
    return { ok: true, id: row.id, status: "REPLAYED", replayed_by: auth.user.id, replayed_at: replayedAt };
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
      conditions.push("action ILIKE ?");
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
    const rows = await all<Row>(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT ?`, ...params, limit);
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
      conditions.push("action ILIKE ?");
      params.push(`%${filter.action}%`);
    }
    if (filter.resource_type) {
      conditions.push("resource_type = ?");
      params.push(filter.resource_type);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await all<Row>(`SELECT * FROM audit_logs ${where} ORDER BY created_at DESC LIMIT 1000`, ...params);
    const id = newId("export");
    const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const payload = rows.map((row) => ({ ...row, detail: parseJson(row.detail, {}) }));
    const resultRef = await putObject(`audit/exports/${id}.json`, JSON.stringify(payload), "application/json");
    await run(
      "INSERT INTO audit_exports (id, requester, filter, status, result_json, result_ref, expires_at, created_at) VALUES (?, ?, ?, 'READY', ?, ?, ?, ?)",
      id, auth.user.id, json(filter), "[]", resultRef, expiresAt, now(),
    );
    await auditRequest(request, "audit.export", "audit_export", id, filter);
    return { id, status: "READY", expires_at: expiresAt, download_url: `/api/v1/audit-exports/${id}/download` };
  });

  app.get("/api/v1/audit-exports/:id", async (request) => {
    requirePermission(request, "audit:read");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT id, requester, filter, status, expires_at, created_at FROM audit_exports WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "EXPORT_NOT_FOUND", "导出任务不存在");
    return { ...row, filter: parseJson(row.filter, {}), download_url: `/api/v1/audit-exports/${String(row.id)}/download` };
  });

  app.get("/api/v1/audit-exports/:id/download", async (request, reply) => {
    requirePermission(request, "audit:export");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM audit_exports WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "EXPORT_NOT_FOUND", "导出任务不存在");
    if (String(row.expires_at) <= now()) throw apiError(410, "EXPORT_EXPIRED", "导出链接已过期");
    const content = typeof row.result_ref === "string" && row.result_ref
      ? await getObjectText(keyFromRef(row.result_ref))
      : JSON.stringify(parseJson(row.result_json, []));
    reply.header("Content-Disposition", `attachment; filename="audit-export-${String(row.id)}.json"`);
    reply.type("application/json; charset=utf-8");
    return content;
  });

  app.get("/api/v1/admin-users", async (request) => {
    requirePermission(request, "security:manage");
    const rows = await all<Row>("SELECT id, email, name, role, wps_user_id, status, last_login_at, created_at FROM users ORDER BY created_at ASC");
    return { items: rows.map((row) => ({ ...row, role_label: ROLE_LABELS[String(row.role) as Role] ?? String(row.role) })) };
  });

  app.patch("/api/v1/admin-users/:id/role", async (request) => {
    requirePermission(request, "security:manage");
    const params = request.params as { id?: string };
    const body = requireBody(request);
    const role = bodyString(body, "role");
    if (!(role in ROLE_LABELS)) throw apiError(422, "INVALID_ROLE", "角色不存在");
    const user = await get<Row>("SELECT * FROM users WHERE id = ?", params.id ?? "");
    if (!user) throw apiError(404, "USER_NOT_FOUND", "用户不存在");
    await run("UPDATE users SET role = ? WHERE id = ?", role, params.id ?? "");
    await auditRequest(request, "role.update", "user", params.id ?? "", { from: user.role, to: role });
    const updated = await get<Row>("SELECT id, email, name, role, wps_user_id, status, last_login_at, created_at FROM users WHERE id = ?", params.id ?? "");
    return { ...updated, role_label: ROLE_LABELS[role as Role] };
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
