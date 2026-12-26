import type { FastifyInstance } from "fastify";
import { all, get, parseJson } from "../db.js";
import { hasPermission, requireAuth, requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyString, requireBody } from "../http.js";
import {
  buildRunDetail,
  cancelRun,
  decideApproval,
  retryRun,
  runStatusLabel,
  simulateMessage,
} from "../agent-runtime.js";
import { subscribeSse, type SseClient } from "../events.js";

type Row = Record<string, unknown>;

function messageView(row: Row): Row {
  return { ...row, attachments: parseJson<unknown[]>(row.attachments, []) };
}

function queryText(query: unknown, key: string): string | undefined {
  if (!query || typeof query !== "object" || Array.isArray(query)) return undefined;
  const value = (query as Record<string, unknown>)[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function skillApprovalView(row: Row): Row {
  return {
    ...row,
    parameter_summary: parseJson(row.parameter_summary, {}),
  };
}

export function registerRunRoutes(app: FastifyInstance): void {
  app.get("/api/v1/conversations", async (request) => {
    requirePermission(request, "run:read");
    const userId = queryText(request.query, "user_id");
    const chatType = queryText(request.query, "chat_type");
    const limit = Math.min(100, Math.max(1, Number(queryText(request.query, "limit") ?? 50)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (userId) {
      conditions.push("c.user_id = ?");
      params.push(userId);
    }
    if (chatType) {
      conditions.push("c.chat_type = ?");
      params.push(chatType);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await all<Row>(
      `SELECT c.*,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count,
        (SELECT status FROM runs r WHERE r.conversation_id = c.id ORDER BY r.created_at DESC LIMIT 1) AS latest_run_status,
        (SELECT id FROM runs r WHERE r.conversation_id = c.id ORDER BY r.created_at DESC LIMIT 1) AS latest_run_id
       FROM conversations c
       ${where}
       ORDER BY c.updated_at DESC
       LIMIT ?`,
      ...params, limit,
    );
    return { items: rows, next_cursor: null };
  });

  app.get("/api/v1/conversations/:id", async (request) => {
    requirePermission(request, "run:read");
    const params = request.params as { id?: string };
    const conversation = await get<Row>("SELECT * FROM conversations WHERE id = ?", params.id ?? "");
    if (!conversation) throw apiError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
    const messages = (await all<Row>("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC", String(conversation.id))).map(messageView);
    const runs = await all<Row>("SELECT * FROM runs WHERE conversation_id = ? ORDER BY created_at DESC", String(conversation.id));
    return { conversation, messages, runs };
  });

  app.get("/api/v1/conversations/:id/messages", async (request) => {
    requirePermission(request, "run:read");
    const params = request.params as { id?: string };
    const conversation = await get<Row>("SELECT id FROM conversations WHERE id = ?", params.id ?? "");
    if (!conversation) throw apiError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
    return { items: (await all<Row>("SELECT * FROM messages WHERE conversation_id = ? ORDER BY created_at ASC", String(conversation.id))).map(messageView) };
  });

  app.get("/api/v1/runs", async (request) => {
    requirePermission(request, "run:read");
    const status = queryText(request.query, "status");
    const userId = queryText(request.query, "user_id");
    const releaseId = queryText(request.query, "config_release_id");
    const limit = Math.min(100, Math.max(1, Number(queryText(request.query, "limit") ?? 50)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (status) {
      conditions.push("r.status = ?");
      params.push(status);
    }
    if (userId) {
      conditions.push("c.user_id = ?");
      params.push(userId);
    }
    if (releaseId) {
      conditions.push("r.config_release_id = ?");
      params.push(releaseId);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await all<Row>(
      `SELECT r.id, r.conversation_id, r.agent_version_id, r.config_release_id, r.status, r.trace_id,
              r.started_at, r.finished_at, r.error_code, r.error_message, r.created_at,
              c.user_id, c.user_display_name, c.chat_id, c.chat_type, c.title,
              (SELECT COUNT(*) FROM run_steps s WHERE s.run_id = r.id) AS step_count,
              (SELECT COUNT(*) FROM approvals a WHERE a.run_id = r.id AND a.status = 'PENDING') AS pending_approvals
       FROM runs r JOIN conversations c ON c.id = r.conversation_id
       ${where}
       ORDER BY r.created_at DESC
       LIMIT ?`,
      ...params, limit,
    );
    return {
      items: rows.map((row) => ({ ...row, status_label: runStatusLabel(String(row.status)) })),
      next_cursor: null,
    };
  });

  app.get("/api/v1/runs/:id", async (request) => {
    requirePermission(request, "run:read");
    const params = request.params as { id?: string };
    const detail = await buildRunDetail(params.id ?? "");
    if (!detail) throw apiError(404, "RUN_NOT_FOUND", "运行记录不存在");
    return detail;
  });

  app.get("/api/v1/runs/:id/timeline", async (request) => {
    requirePermission(request, "run:read");
    const params = request.params as { id?: string };
    const detail = await buildRunDetail(params.id ?? "");
    if (!detail) throw apiError(404, "RUN_NOT_FOUND", "运行记录不存在");
    return detail;
  });

  app.get("/api/v1/runs/:id/stream", async (request, reply) => {
    requirePermission(request, "run:read");
    const params = request.params as { id?: string };
    const runId = params.id ?? "";
    const detail = await buildRunDetail(runId);
    if (!detail) throw apiError(404, "RUN_NOT_FOUND", "运行记录不存在");

    reply.hijack();
    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.write("retry: 3000\n\n");
    reply.raw.write(`event: snapshot\ndata: ${JSON.stringify(detail)}\n\n`);

    const client: SseClient = {
      id: `run-${runId}-${Date.now()}`,
      write: (chunk) => reply.raw.write(chunk),
      close: () => reply.raw.end(),
    };
    const unsubscribe = subscribeSse(`run:${runId}`, client);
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

  app.post("/api/v1/runs/:id/cancel", async (request) => {
    const auth = requirePermission(request, "run:cancel");
    const params = request.params as { id?: string };
    const body = requireBody(request);
    const reason = bodyString(body, "reason", "用户取消");
    const result = await cancelRun(params.id ?? "", auth.user.id, reason);
    await auditRequest(request, "run.cancel", "run", params.id ?? "", { reason });
    return { ok: true, run: result };
  });

  app.post("/api/v1/runs/:id/retry", async (request) => {
    const auth = requirePermission(request, "run:retry");
    const params = request.params as { id?: string };
    const result = await retryRun(params.id ?? "", auth.user.id);
    await auditRequest(request, "run.retry", "run", result.id, { retry_of: params.id });
    return { ok: true, run: result };
  });

  app.get("/api/v1/approvals", async (request) => {
    requirePermission(request, "approval:read");
    const status = queryText(request.query, "status");
    const limit = Math.min(100, Math.max(1, Number(queryText(request.query, "limit") ?? 50)));
    const conditions: string[] = [];
    const params: Array<string | number> = [];
    if (status) {
      conditions.push("a.status = ?");
      params.push(status);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = await all<Row>(
      `SELECT a.*, r.status AS run_status, r.trace_id, r.conversation_id, c.user_id, c.user_display_name, c.chat_id, c.chat_type, c.title AS conversation_title
       FROM approvals a
       JOIN runs r ON r.id = a.run_id
       LEFT JOIN conversations c ON c.id = r.conversation_id
       ${where}
       ORDER BY CASE WHEN a.status = 'PENDING' THEN 0 ELSE 1 END, a.created_at DESC
       LIMIT ?`,
      ...params, limit,
    );
    return { items: rows.map(skillApprovalView), next_cursor: null };
  });

  app.get("/api/v1/approvals/:id", async (request) => {
    requirePermission(request, "approval:read");
    const params = request.params as { id?: string };
    const approval = await get<Row>(
      `SELECT a.*, c.user_id, c.user_display_name, c.title AS conversation_title
       FROM approvals a
       JOIN runs r ON r.id = a.run_id
       LEFT JOIN conversations c ON c.id = r.conversation_id
       WHERE a.id = ?`,
      params.id ?? "",
    );
    if (!approval) throw apiError(404, "APPROVAL_NOT_FOUND", "审批不存在");
    const run = await buildRunDetail(String(approval.run_id));
    const { pending_state: _pendingState, ...safeApproval } = approval;
    return { approval: skillApprovalView(safeApproval), run };
  });

  app.post("/api/v1/approvals/:id/decision", async (request) => {
    const auth = requireAuth(request);
    const params = request.params as { id?: string };
    const body = requireBody(request);
    const decision = bodyString(body, "decision");
    if (decision !== "approve" && decision !== "reject") throw apiError(422, "INVALID_DECISION", "decision 必须是 approve 或 reject");
    const result = await decideApproval({
      approvalId: params.id ?? "",
      decision,
      actorId: auth.user.id,
      actorWpsUserId: auth.user.wps_user_id,
      canOverride: hasPermission(auth, "approval:decide"),
      actorType: "console",
      reason: bodyString(body, "reason", ""),
      parameterHash: bodyString(body, "parameter_hash") || undefined,
    });
    await auditRequest(request, `approval.${decision}`, "approval", params.id ?? "", { reason: bodyString(body, "reason", "") });
    const { pending_state: _pendingState, ...safeResult } = result;
    return skillApprovalView(safeResult);
  });

  app.post("/api/v1/dev/simulate-message", async (request) => {
    requirePermission(request, "run:read");
    const body = requireBody(request);
    const text = bodyString(body, "text").trim();
    if (!text) throw apiError(422, "TEXT_REQUIRED", "消息文本不能为空");
    const result = await simulateMessage({
      text,
      userId: bodyString(body, "user_id") || undefined,
      chatId: bodyString(body, "chat_id") || undefined,
      appRef: bodyString(body, "app_ref") || undefined,
      appId: bodyString(body, "app_id") || undefined,
    });
    await auditRequest(request, "dev.simulate_message", "conversation", result.conversation_id ?? "unknown", { text_preview: text.slice(0, 80), run_id: result.run_id });
    return result;
  });
}
