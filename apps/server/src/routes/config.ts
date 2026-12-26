import type { FastifyInstance } from "fastify";
import { get, now, run, all } from "../db.js";
import { hasPermission, requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyArray, bodyObject, bodyString, requireBody } from "../http.js";
import { getDeploymentSummary } from "../release-service.js";
import { fingerprintSecret } from "../security.js";
import { emitRuntimeChanged } from "../events.js";
import { setSecret } from "../vault.js";
import {
  appView,
  createApp,
  deleteApp,
  listApps,
  requireAppRow,
  testAppConnection,
  updateApp,
  type AppInput,
} from "../app-service.js";

type Row = Record<string, unknown>;

function checkEtag(request: { headers: Record<string, string | string[] | undefined> }, current: number): void {
  const header = request.headers["if-match"];
  if (typeof header !== "string" || !header.trim()) return;
  const normalized = header.replace(/^"|"$/g, "");
  if (normalized !== String(current)) {
    throw apiError(409, "CONFIG_VERSION_CONFLICT", "配置已被其他请求修改", { current_etag: `"${current}"` });
  }
}

function vaultKeyFor(secretName: string): string {
  if (secretName === "model_provider_key") return "model_api_key";
  return secretName;
}

function appInputFromBody(body: Record<string, unknown>): AppInput {
  const input: AppInput = {};
  if (body.app_id !== undefined) input.app_id = bodyString(body, "app_id");
  if (body.name !== undefined) input.name = bodyString(body, "name");
  if (body.callback_url !== undefined) input.callback_url = bodyString(body, "callback_url");
  if (body.scopes !== undefined) input.scopes = Array.isArray(body.scopes) ? bodyArray<string>(body, "scopes") : [];
  if (body.status !== undefined) input.status = bodyString(body, "status");
  if (body.app_secret !== undefined) input.app_secret = bodyString(body, "app_secret");
  if (body.encrypt_key !== undefined) input.encrypt_key = bodyString(body, "encrypt_key");
  if (body.default_agent_id !== undefined) input.default_agent_id = bodyString(body, "default_agent_id");
  if (body.visibility !== undefined) input.visibility = bodyString(body, "visibility");
  if (body.bot_config !== undefined) input.bot_config = bodyObject(body, "bot_config");
  return input;
}

export function registerConfigRoutes(app: FastifyInstance): void {
  app.get("/api/v1/deployment", async (request) => {
    requirePermission(request, "deployment:read");
    return getDeploymentSummary();
  });

  app.get("/api/v1/apps", async (request) => {
    requirePermission(request, "app:read");
    return { items: await listApps() };
  });

  app.post("/api/v1/apps", async (request) => {
    requirePermission(request, "app:write");
    const body = requireBody(request);
    const created = await createApp(appInputFromBody(body));
    await auditRequest(request, "app.create", "wps_app", String(created.app_id), { id: created.id, app_id: created.app_id, name: created.name });
    emitRuntimeChanged();
    return created;
  });

  app.get("/api/v1/apps/:id", async (request) => {
    requirePermission(request, "app:read");
    const params = request.params as { id?: string };
    return appView(await requireAppRow(params.id ?? ""));
  });

  app.put("/api/v1/apps/:id", async (request) => {
    requirePermission(request, "app:write");
    const params = request.params as { id?: string };
    const current = await requireAppRow(params.id ?? "");
    checkEtag(request, Number(current.etag));
    const body = requireBody(request);
    const updated = await updateApp(params.id ?? "", appInputFromBody(body));
    await auditRequest(request, "app.update", "wps_app", String(updated.app_id), {
      id: updated.id,
      etag: updated.etag,
      scopes: updated.scopes,
      callback_url: updated.callback_url,
      status: updated.status,
      secret_rotated: Boolean(body.app_secret),
      encrypt_key_rotated: Boolean(body.encrypt_key),
      default_agent_id: body.default_agent_id,
      bot_config_updated: body.bot_config !== undefined,
    });
    emitRuntimeChanged();
    return updated;
  });

  app.delete("/api/v1/apps/:id", async (request) => {
    requirePermission(request, "app:write");
    const params = request.params as { id?: string };
    const current = await requireAppRow(params.id ?? "");
    await deleteApp(params.id ?? "");
    await auditRequest(request, "app.delete", "wps_app", String(current.app_id), { id: current.id, app_id: current.app_id });
    emitRuntimeChanged();
    return { ok: true };
  });

  app.post("/api/v1/apps/:id/test-connection", async (request) => {
    requirePermission(request, "app:read");
    const params = request.params as { id?: string };
    const appRow = await requireAppRow(params.id ?? "");
    const result = await testAppConnection(appRow, { syncName: hasPermission(request.auth, "app:write") });
    await auditRequest(request, "app.test_connection", "wps_app", String(appRow.app_id), {
      ok: result.ok,
      profile_name: result.profile?.name ?? null,
      name_synced: result.name_synced,
    });
    if (result.name_synced) emitRuntimeChanged();
    return result;
  });

  app.get("/api/v1/secrets", async (request) => {
    requirePermission(request, "security:manage");
    const rows = await all<Row>("SELECT name, purpose, fingerprint, status, updated_at FROM secrets ORDER BY name ASC");
    return { items: rows };
  });

  app.post("/api/v1/secrets/:name", async (request) => {
    requirePermission(request, "security:manage");
    const params = request.params as { name?: string };
    const name = params.name ?? "";
    const existing = await get<Row>("SELECT * FROM secrets WHERE name = ?", name);
    if (!existing) throw apiError(404, "SECRET_NOT_FOUND", "密钥引用不存在");
    const body = requireBody(request);
    const value = bodyString(body, "value");
    if (!value || value.length < 6) throw apiError(422, "INVALID_SECRET", "密钥值长度至少 6 位");
    const fingerprint = fingerprintSecret(value);
    const vaultKey = vaultKeyFor(name);
    await setSecret(vaultKey, value);
    await run("UPDATE secrets SET fingerprint = ?, status = 'ACTIVE', updated_at = ? WHERE name = ?", fingerprint, now(), name);
    await run("UPDATE model_routes SET api_key_fingerprint = ? WHERE api_key_ref = ?", fingerprint, vaultKey);
    await auditRequest(request, "secret.rotate", "secret", name, { fingerprint });
    emitRuntimeChanged();
    return { name, purpose: existing.purpose, fingerprint, status: "ACTIVE", updated_at: now() };
  });
}
