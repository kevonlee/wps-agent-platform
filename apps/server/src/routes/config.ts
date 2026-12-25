import type { FastifyInstance } from "fastify";
import { get, now, parseJson, run, all } from "../db.js";
import { requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyArray, bodyObject, bodyString, requireBody } from "../http.js";
import { getDeploymentSummary } from "../release-service.js";
import { fingerprintSecret } from "../security.js";
import { emitRuntimeChanged } from "../events.js";

type Row = Record<string, unknown>;

function appView(row: Row): Record<string, unknown> {
  return {
    ...row,
    scopes: parseJson(row.scopes, []),
  };
}

function botView(row: Row): Record<string, unknown> {
  return {
    ...row,
    config: parseJson(row.config, {}),
  };
}

function checkEtag(request: { headers: Record<string, string | string[] | undefined> }, current: number): void {
  const header = request.headers["if-match"];
  if (typeof header !== "string" || !header.trim()) return;
  const normalized = header.replace(/^"|"$/g, "");
  if (normalized !== String(current)) {
    throw apiError(409, "CONFIG_VERSION_CONFLICT", "配置已被其他请求修改", { current_etag: `"${current}"` });
  }
}

export function registerConfigRoutes(app: FastifyInstance): void {
  app.get("/api/v1/deployment", async (request) => {
    requirePermission(request, "deployment:read");
    return getDeploymentSummary();
  });

  app.get("/api/v1/app", async (request) => {
    requirePermission(request, "app:read");
    const row = get<Row>("SELECT * FROM apps WHERE id = '1'");
    if (!row) throw apiError(404, "APP_NOT_FOUND", "应用配置不存在");
    return appView(row);
  });

  app.put("/api/v1/app", async (request) => {
    requirePermission(request, "app:write");
    const current = get<Row>("SELECT * FROM apps WHERE id = '1'");
    if (!current) throw apiError(404, "APP_NOT_FOUND", "应用配置不存在");
    checkEtag(request, Number(current.etag));
    const body = requireBody(request);
    const name = bodyString(body, "name", String(current.name));
    const callbackUrl = bodyString(body, "callback_url", String(current.callback_url));
    const scopes = Array.isArray(body.scopes) ? bodyArray<string>(body, "scopes") : parseJson<string[]>(current.scopes, []);
    const secretRef = bodyString(body, "secret_ref", String(current.secret_ref));
    const encryptKeyRef = bodyString(body, "encrypt_key_ref", String(current.encrypt_key_ref));
    const nextEtag = Number(current.etag) + 1;
    run(
      `UPDATE apps SET name = ?, callback_url = ?, scopes = ?, secret_ref = ?, encrypt_key_ref = ?, etag = ?, updated_at = ? WHERE id = '1'`,
      name, callbackUrl, JSON.stringify(scopes), secretRef, encryptKeyRef, nextEtag, now(),
    );
    auditRequest(request, "app.update", "wps_app", String(current.app_id), { etag: nextEtag, scopes, callback_url: callbackUrl });
    emitRuntimeChanged();
    const updated = get<Row>("SELECT * FROM apps WHERE id = '1'");
    return updated ? appView(updated) : {};
  });

  app.get("/api/v1/bot", async (request) => {
    requirePermission(request, "bot:read");
    const row = get<Row>("SELECT * FROM bots WHERE id = '1'");
    if (!row) throw apiError(404, "BOT_NOT_FOUND", "Bot 配置不存在");
    return botView(row);
  });

  app.put("/api/v1/bot", async (request) => {
    requirePermission(request, "bot:write");
    const current = get<Row>("SELECT * FROM bots WHERE id = '1'");
    if (!current) throw apiError(404, "BOT_NOT_FOUND", "Bot 配置不存在");
    checkEtag(request, Number(current.etag));
    const body = requireBody(request);
    const name = bodyString(body, "name", String(current.name));
    const visibility = bodyString(body, "visibility", String(current.visibility));
    const config = body.config !== undefined ? bodyObject(body, "config") : parseJson<Record<string, unknown>>(current.config, {});
    const nextEtag = Number(current.etag) + 1;
    run(
      "UPDATE bots SET name = ?, visibility = ?, config = ?, config_version = config_version + 1, etag = ?, updated_at = ? WHERE id = '1'",
      name, visibility, JSON.stringify(config), nextEtag, now(),
    );
    auditRequest(request, "bot.update", "wps_bot", String(current.bot_id), { etag: nextEtag, visibility });
    emitRuntimeChanged();
    const updated = get<Row>("SELECT * FROM bots WHERE id = '1'");
    return updated ? botView(updated) : {};
  });

  app.post("/api/v1/app/test-connection", async (request) => {
    requirePermission(request, "app:read");
    const appRow = get<Row>("SELECT * FROM apps WHERE id = '1'");
    if (!appRow) throw apiError(404, "APP_NOT_FOUND", "应用配置不存在");
    const secret = get<Row>("SELECT * FROM secrets WHERE name = ?", String(appRow.secret_ref));
    const encryptSecret = get<Row>("SELECT * FROM secrets WHERE name = ?", String(appRow.encrypt_key_ref));
    const scopes = parseJson<string[]>(appRow.scopes, []);
    const checks = [
      { name: "callback_url", ok: Boolean(appRow.callback_url), message: `回调地址：${String(appRow.callback_url)}` },
      { name: "app_secret", ok: Boolean(secret && secret.status === "ACTIVE"), message: secret ? `密钥引用有效（${String(secret.fingerprint)}）` : "密钥引用不存在" },
      { name: "encrypt_key", ok: Boolean(encryptSecret && encryptSecret.status === "ACTIVE"), message: encryptSecret ? `加密密钥引用有效（${String(encryptSecret.fingerprint)}）` : "加密密钥引用不存在" },
      { name: "scopes", ok: scopes.length > 0, message: `已配置 ${scopes.length} 个 scope` },
    ];
    auditRequest(request, "app.test_connection", "wps_app", String(appRow.app_id), { ok: checks.every((check) => check.ok) });
    return { ok: checks.every((check) => check.ok), checks, checked_at: now(), note: "本地模式：校验配置与密钥引用；真实 WPS 连通性待接入真实凭据后联调。" };
  });

  app.get("/api/v1/secrets", async (request) => {
    requirePermission(request, "security:manage");
    const rows = all<Row>("SELECT name, purpose, fingerprint, status, updated_at FROM secrets ORDER BY name ASC");
    return { items: rows };
  });

  app.post("/api/v1/secrets/:name", async (request) => {
    requirePermission(request, "security:manage");
    const params = request.params as { name?: string };
    const name = params.name ?? "";
    const existing = get<Row>("SELECT * FROM secrets WHERE name = ?", name);
    if (!existing) throw apiError(404, "SECRET_NOT_FOUND", "密钥引用不存在");
    const body = requireBody(request);
    const value = bodyString(body, "value");
    if (!value || value.length < 6) throw apiError(422, "INVALID_SECRET", "密钥值长度至少 6 位");
    const fingerprint = fingerprintSecret(value);
    run("UPDATE secrets SET fingerprint = ?, status = 'ACTIVE', updated_at = ? WHERE name = ?", fingerprint, now(), name);
    auditRequest(request, "secret.rotate", "secret", name, { fingerprint });
    emitRuntimeChanged();
    return { name, purpose: existing.purpose, fingerprint, status: "ACTIVE", updated_at: now() };
  });
}
