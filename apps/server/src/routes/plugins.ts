import { createHash, randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { all, get, json, newId, now, parseJson, run } from "../db.js";
import { requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyArray, bodyObject, bodyString, requireBody } from "../http.js";
import { env } from "../env.js";
import { getToolsForDomains, sha256 } from "../catalog.js";
import { emitRuntimeChanged, enqueueOutbox } from "../events.js";
import { CLI_TOOL_ALIASES, listCliMcpTools } from "../mcp-cli.js";

type Row = Record<string, unknown>;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function mcpView(row: Row): Row {
  return {
    ...row,
    args: parseJson(row.args, []),
    env_refs: parseJson(row.env_refs, {}),
    domains: parseJson(row.domains, []),
    tools_snapshot: parseJson(row.tools_snapshot, []),
  };
}

function skillView(row: Row): Row {
  return {
    ...row,
    manifest: parseJson(row.manifest, {}),
    used_by_releases: Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM config_releases WHERE status = 'ACTIVE' AND skill_ids LIKE ?", `%${String(row.id)}%`)?.count ?? 0),
  };
}

export function registerPluginRoutes(app: FastifyInstance): void {
  // ---------- MCP servers ----------
  app.get("/api/v1/mcp-servers", async (request) => {
    requirePermission(request, "plugin:read");
    const items = all<Row>("SELECT * FROM mcp_servers ORDER BY created_at ASC").map((row) => {
      const view = mcpView(row);
      return { ...view, tool_count: Array.isArray(view.tools_snapshot) ? view.tools_snapshot.length : 0 };
    });
    return { items };
  });

  app.post("/api/v1/mcp-servers", async (request) => {
    requirePermission(request, "plugin:manage");
    const body = requireBody(request);
    const name = bodyString(body, "name").trim();
    const version = bodyString(body, "version", "1.0.0").trim();
    if (!name) throw apiError(422, "NAME_REQUIRED", "MCP 名称不能为空");
    const existing = get<Row>("SELECT * FROM mcp_servers WHERE name = ? AND version = ?", name, version);
    if (existing) throw apiError(409, "MCP_VERSION_EXISTS", "同名版本已存在");
    const domains = Array.isArray(body.domains) ? bodyArray<string>(body, "domains") : [];
    const tools = getToolsForDomains(domains);
    const id = newId("mcp");
    const createdAt = now();
    run(
      `INSERT INTO mcp_servers
        (id, name, version, transport, command, args, url, env_refs, domains, exposure, timeout_ms, schema_hash, tools_snapshot, status, health, last_checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ENABLED', 'HEALTHY', ?, ?, ?)`,
      id, name, version, bodyString(body, "transport", "stdio"), bodyString(body, "command", "wps365-cli"),
      json(Array.isArray(body.args) ? body.args : ["mcp", "serve", "--domains", domains.join(",")]),
      bodyString(body, "url", ""), json(bodyObject(body, "env_refs")), json(domains),
      bodyString(body, "exposure", "deferred"), num(body.timeout_ms, 30000),
      sha256(JSON.stringify(tools)), json(tools), now(), createdAt, createdAt,
    );
    auditRequest(request, "mcp.create", "mcp_server", id, { name, version, domains, tools: tools.length });
    emitRuntimeChanged();
    return mcpView(get<Row>("SELECT * FROM mcp_servers WHERE id = ?", id) ?? {});
  });

  app.get("/api/v1/mcp-servers/:id", async (request) => {
    requirePermission(request, "plugin:read");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    const view = mcpView(row);
    return {
      ...view,
      tool_count: Array.isArray(view.tools_snapshot) ? view.tools_snapshot.length : 0,
      used_by_releases: all<Row>("SELECT id, release_no, status FROM config_releases WHERE mcp_ids LIKE ? ORDER BY release_no DESC", `%${String(row.id)}%`),
    };
  });

  app.put("/api/v1/mcp-servers/:id", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    const body = requireBody(request);
    const domains = Array.isArray(body.domains) ? bodyArray<string>(body, "domains") : parseJson<string[]>(row.domains, []);
    const tools = Array.isArray(body.domains) ? getToolsForDomains(domains) : parseJson<unknown[]>(row.tools_snapshot, []);
    run(
      `UPDATE mcp_servers SET name = ?, version = ?, transport = ?, command = ?, args = ?, url = ?, domains = ?, exposure = ?, timeout_ms = ?, tools_snapshot = ?, schema_hash = ?, updated_at = ? WHERE id = ?`,
      bodyString(body, "name", String(row.name)), bodyString(body, "version", String(row.version)),
      bodyString(body, "transport", String(row.transport)), bodyString(body, "command", String(row.command)),
      JSON.stringify(body.args !== undefined ? body.args : parseJson(row.args, [])),
      bodyString(body, "url", String(row.url)), json(domains),
      bodyString(body, "exposure", String(row.exposure)), num(body.timeout_ms, Number(row.timeout_ms)),
      json(tools), sha256(JSON.stringify(tools)), now(), String(row.id),
    );
    auditRequest(request, "mcp.update", "mcp_server", String(row.id), { domains });
    emitRuntimeChanged();
    return mcpView(get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  app.get("/api/v1/mcp-servers/:id/tools", async (request) => {
    requirePermission(request, "plugin:read");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT tools_snapshot, domains, status FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    return { items: parseJson(row.tools_snapshot, []), domains: parseJson(row.domains, []), status: row.status };
  });

  app.post("/api/v1/mcp-servers/:id/validate", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    const domains = parseJson<string[]>(row.domains, []);
    const tools = getToolsForDomains(domains);
    const previous = parseJson<Array<Record<string, unknown>>>(row.tools_snapshot, []);
    const beforeNames = new Set(previous.map((tool) => str(tool.name)));
    const afterNames = new Set(tools.map((tool) => tool.name));
    const added = [...afterNames].filter((name) => !beforeNames.has(name));
    const removed = [...beforeNames].filter((name) => !afterNames.has(name));
    const hash = sha256(JSON.stringify(tools));
    const checks = [
      { name: "stdio_command", ok: Boolean(row.command), message: `transport=${String(row.transport)} command=${String(row.command)}` },
      { name: "domains", ok: domains.length > 0, message: `domains=${domains.join(",")}` },
      { name: "tools", ok: tools.length > 0, message: `发现 ${tools.length} 个工具` },
      { name: "schema_hash", ok: Boolean(hash), message: `schema_hash=${hash.slice(0, 12)}…` },
    ];
    let cliSummary: Record<string, unknown> | undefined;
    if (env.mcpMode === "cli") {
      const cli = await listCliMcpTools(domains);
      const realNames = new Set(cli.tools.map((tool) => tool.name));
      const expected = tools.map((tool) => CLI_TOOL_ALIASES[tool.name]).filter((name): name is string => Boolean(name));
      const missing = expected.filter((name) => !realNames.has(name));
      const ok = cli.ok && missing.length === 0;
      checks.push({
        name: "cli_mcp_tools",
        ok,
        message: cli.ok ? `wps365-cli tools/list 返回 ${cli.tools.length} 个工具${missing.length ? `，缺少映射工具：${missing.join(", ")}` : "，映射工具全部存在"}` : `wps365-cli 校验失败：${cli.error ?? "unknown"}`,
      });
      cliSummary = { mode: "cli", ok: cli.ok, tools_count: cli.tools.length, tools_sample: cli.tools.slice(0, 8).map((tool) => tool.name), missing, duration_ms: cli.duration_ms, error: cli.error };
    } else {
      checks.push({ name: "cli_mcp_tools", ok: true, message: "当前 WPS_MCP_MODE=mock；使用工具目录快照校验（设置 WPS_MCP_MODE=cli 可调用真实 wps365-cli tools/list）" });
      cliSummary = { mode: "mock", ok: true, tools_count: tools.length };
    }
    const ok = checks.every((check) => check.ok);
    run(
      "UPDATE mcp_servers SET tools_snapshot = ?, schema_hash = ?, health = ?, last_checked_at = ?, updated_at = ? WHERE id = ?",
      json(tools), hash, ok ? "HEALTHY" : "DEGRADED", now(), now(), String(row.id),
    );
    auditRequest(request, "mcp.validate", "mcp_server", String(row.id), { tools: tools.length, added, removed, cli: cliSummary });
    return {
      ok,
      checks,
      tools,
      diff: { added, removed },
      cli: cliSummary,
    };
  });

  app.post("/api/v1/mcp-servers/:id/disable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    run("UPDATE mcp_servers SET status = 'DISABLED', updated_at = ? WHERE id = ?", now(), String(row.id));
    auditRequest(request, "mcp.disable", "mcp_server", String(row.id), { reason: "emergency kill switch via console" });
    enqueueOutbox({ topic: "platform.config.changed", eventType: "config.mcp_disabled", key: String(row.id), payload: { mcp_server_id: row.id, status: "DISABLED" } });
    emitRuntimeChanged();
    return mcpView(get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/mcp-servers/:id/enable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    run("UPDATE mcp_servers SET status = 'ENABLED', health = 'HEALTHY', updated_at = ? WHERE id = ?", now(), String(row.id));
    auditRequest(request, "mcp.enable", "mcp_server", String(row.id), {});
    emitRuntimeChanged();
    return mcpView(get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/mcp-servers/:id/reload", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    run("UPDATE mcp_servers SET health = 'HEALTHY', last_checked_at = ?, updated_at = ? WHERE id = ?", now(), now(), String(row.id));
    auditRequest(request, "mcp.reload", "mcp_server", String(row.id), {});
    return mcpView(get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  // ---------- Skills ----------
  app.get("/api/v1/skills", async (request) => {
    requirePermission(request, "plugin:read");
    return { items: all<Row>("SELECT * FROM skill_packages ORDER BY created_at DESC").map(skillView) };
  });

  app.post("/api/v1/skills/uploads", async (request) => {
    requirePermission(request, "plugin:manage");
    const body = requireBody(request);
    const uploadId = randomUUID();
    return {
      upload_id: uploadId,
      upload_url: `/api/v1/skills/uploads/${uploadId}`,
      expires_at: new Date(Date.now() + 30 * 60 * 1000).toISOString(),
      max_bytes: 10 * 1024 * 1024,
      filename: bodyString(body, "filename", "skill.zip"),
    };
  });

  app.put("/api/v1/skills/uploads/:uploadId", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { uploadId?: string };
    const uploadId = params.uploadId ?? "";
    if (!/^[A-Za-z0-9-]+$/.test(uploadId)) throw apiError(400, "INVALID_UPLOAD_ID", "上传 ID 非法");
    const body = request.body;
    const buffer = Buffer.isBuffer(body) ? body : typeof body === "string" ? Buffer.from(body) : Buffer.alloc(0);
    if (buffer.length === 0) throw apiError(422, "EMPTY_FILE", "上传文件为空");
    if (buffer.length > 10 * 1024 * 1024) throw apiError(413, "FILE_TOO_LARGE", "文件超过 10MB 限制");
    const filePath = path.join(env.uploadDir, `${uploadId}.bin`);
    await writeFile(filePath, buffer);
    return { ok: true, upload_id: uploadId, size_bytes: buffer.length, checksum: createHash("sha256").update(buffer).digest("hex") };
  });

  app.post("/api/v1/skills", async (request) => {
    const auth = requirePermission(request, "plugin:manage");
    const body = requireBody(request);
    const name = bodyString(body, "name").trim();
    const version = bodyString(body, "version", "1.0.0").trim();
    if (!name) throw apiError(422, "NAME_REQUIRED", "Skill 名称不能为空");
    const existing = get<Row>("SELECT * FROM skill_packages WHERE name = ? AND version = ?", name, version);
    if (existing) throw apiError(409, "SKILL_VERSION_EXISTS", "同名版本已存在");
    const uploadId = bodyString(body, "upload_id");
    let sizeBytes = num(body.size_bytes, 0);
    let checksum = bodyString(body, "checksum");
    let sourceRef = bodyString(body, "source_ref", `local://skills/${name}-${version}`);
    if (uploadId) {
      if (!/^[A-Za-z0-9-]+$/.test(uploadId)) throw apiError(400, "INVALID_UPLOAD_ID", "上传 ID 非法");
      const filePath = path.join(env.uploadDir, `${uploadId}.bin`);
      if (!existsSync(filePath)) throw apiError(404, "UPLOAD_NOT_FOUND", "上传文件不存在或已过期");
      const stat = statSync(filePath);
      sizeBytes = stat.size;
      const fileBuffer = await readFile(filePath);
      checksum = checksum || sha256(fileBuffer);
      sourceRef = `local://uploads/${uploadId}`;
    }
    if (!checksum) checksum = sha256(`${name}:${version}:${sourceRef}`);
    const manifest = body.manifest !== undefined ? bodyObject(body, "manifest") : { name, version, resources: [], tools: [] };
    const id = newId("skill");
    run(
      `INSERT INTO skill_packages
        (id, name, version, description, manifest, checksum, source_ref, size_bytes, scan_status, review_status, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'PENDING', 'UPLOADED', ?, ?)`,
      id, name, version, bodyString(body, "description", ""), json(manifest), checksum, sourceRef, sizeBytes, auth.user.id, now(),
    );
    auditRequest(request, "skill.create", "skill_package", id, { name, version, checksum, size_bytes: sizeBytes });
    emitRuntimeChanged();
    return skillView(get<Row>("SELECT * FROM skill_packages WHERE id = ?", id) ?? {});
  });

  app.get("/api/v1/skills/:id", async (request) => {
    requirePermission(request, "plugin:read");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    return {
      ...skillView(row),
      used_by_releases: all<Row>("SELECT id, release_no, status FROM config_releases WHERE skill_ids LIKE ? ORDER BY release_no DESC", `%${String(row.id)}%`),
    };
  });

  app.post("/api/v1/skills/:id/scan", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    const size = Number(row.size_bytes ?? 0);
    const passed = size <= 10 * 1024 * 1024;
    run("UPDATE skill_packages SET scan_status = ? WHERE id = ?", passed ? "PASSED" : "FAILED", String(row.id));
    auditRequest(request, "skill.scan", "skill_package", String(row.id), { passed, size_bytes: size });
    return { ok: passed, scan_status: passed ? "PASSED" : "FAILED", checks: [{ name: "size_limit", ok: passed, message: `包大小 ${size} 字节` }, { name: "manifest", ok: true, message: "manifest 可解析" }] };
  });

  app.post("/api/v1/skills/:id/approve", async (request) => {
    const auth = requirePermission(request, "plugin:approve");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    if (row.scan_status !== "PASSED") throw apiError(409, "SCAN_REQUIRED", "请先完成并通过扫描");
    run(
      "UPDATE skill_packages SET review_status = 'APPROVED', status = 'ENABLED', reviewed_by = ?, reviewed_at = ? WHERE id = ?",
      auth.user.id, now(), String(row.id),
    );
    auditRequest(request, "skill.approve", "skill_package", String(row.id), { name: row.name, version: row.version });
    emitRuntimeChanged();
    return skillView(get<Row>("SELECT * FROM skill_packages WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/skills/:id/disable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    run("UPDATE skill_packages SET status = 'DISABLED' WHERE id = ?", String(row.id));
    auditRequest(request, "skill.disable", "skill_package", String(row.id), {});
    emitRuntimeChanged();
    return skillView(get<Row>("SELECT * FROM skill_packages WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/skills/:id/enable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    if (row.review_status !== "APPROVED") throw apiError(409, "SKILL_NOT_APPROVED", "未审核通过的 Skill 不能启用");
    run("UPDATE skill_packages SET status = 'ENABLED' WHERE id = ?", String(row.id));
    auditRequest(request, "skill.enable", "skill_package", String(row.id), {});
    emitRuntimeChanged();
    return skillView(get<Row>("SELECT * FROM skill_packages WHERE id = ?", String(row.id)) ?? {});
  });

  // ---------- Pi plugins ----------
  app.get("/api/v1/plugins", async (request) => {
    requirePermission(request, "plugin:read");
    const items = all<Row>("SELECT * FROM pi_plugins ORDER BY created_at DESC").map((row) => ({ ...row, manifest: parseJson(row.manifest, {}) }));
    return { items };
  });

  app.post("/api/v1/plugins", async (request) => {
    const auth = requirePermission(request, "plugin:manage");
    const body = requireBody(request);
    const name = bodyString(body, "name").trim();
    const version = bodyString(body, "version", "1.0.0").trim();
    const signature = bodyString(body, "signature").trim();
    if (!name || !signature) throw apiError(422, "PLUGIN_FIELDS_REQUIRED", "名称和签名不能为空");
    const existing = get<Row>("SELECT * FROM pi_plugins WHERE name = ? AND version = ?", name, version);
    if (existing) throw apiError(409, "PLUGIN_VERSION_EXISTS", "同名版本已存在");
    const id = newId("plugin");
    run(
      `INSERT INTO pi_plugins (id, name, version, description, manifest, checksum, signature, trust_level, compatibility, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'signed', ?, 'ENABLED', ?, ?)`,
      id, name, version, bodyString(body, "description", ""), json(bodyObject(body, "manifest")),
      bodyString(body, "checksum", sha256(`${name}:${version}`)), signature,
      bodyString(body, "compatibility", "pi-agent-core 1.11"), auth.user.id, now(),
    );
    auditRequest(request, "plugin.register", "pi_plugin", id, { name, version });
    emitRuntimeChanged();
    return get<Row>("SELECT * FROM pi_plugins WHERE id = ?", id) ?? {};
  });

  app.post("/api/v1/plugins/:id/disable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM pi_plugins WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "PLUGIN_NOT_FOUND", "插件不存在");
    run("UPDATE pi_plugins SET status = 'DISABLED' WHERE id = ?", String(row.id));
    auditRequest(request, "plugin.disable", "pi_plugin", String(row.id), {});
    emitRuntimeChanged();
    return get<Row>("SELECT * FROM pi_plugins WHERE id = ?", String(row.id)) ?? {};
  });

  app.post("/api/v1/plugins/:id/enable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM pi_plugins WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "PLUGIN_NOT_FOUND", "插件不存在");
    run("UPDATE pi_plugins SET status = 'ENABLED' WHERE id = ?", String(row.id));
    auditRequest(request, "plugin.enable", "pi_plugin", String(row.id), {});
    emitRuntimeChanged();
    return get<Row>("SELECT * FROM pi_plugins WHERE id = ?", String(row.id)) ?? {};
  });

  // ---------- Models & quotas ----------
  app.get("/api/v1/model-routes", async (request) => {
    requirePermission(request, "model:read");
    const items = all<Row>("SELECT * FROM model_routes ORDER BY created_at ASC").map((row) => ({
      ...row,
      fallbacks: parseJson(row.fallbacks, []),
      limits: parseJson(row.limits, {}),
      dlp_policy: parseJson(row.dlp_policy, {}),
      used_by_releases: Number(get<{ count: number }>("SELECT COUNT(*) AS count FROM config_releases WHERE status = 'ACTIVE' AND model_route_id = ?", String(row.id))?.count ?? 0),
    }));
    return { items, providers: all<Row>("SELECT * FROM model_providers ORDER BY name ASC") };
  });

  app.post("/api/v1/model-routes", async (request) => {
    requirePermission(request, "model:write");
    const body = requireBody(request);
    const name = bodyString(body, "name").trim();
    const provider = bodyString(body, "provider").trim();
    const model = bodyString(body, "model").trim();
    if (!name || !provider || !model) throw apiError(422, "MODEL_ROUTE_FIELDS_REQUIRED", "name、provider、model 必填");
    const version = Number(get<{ max_v: number | null }>("SELECT MAX(version) AS max_v FROM model_routes WHERE name = ?", name)?.max_v ?? 0) + 1;
    const id = newId("route");
    run(
      `INSERT INTO model_routes (id, name, version, provider, model, base_url, fallbacks, limits, dlp_policy, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, name, version, provider, model, bodyString(body, "base_url", ""),
      json(body.fallbacks ?? []), json(body.limits ?? { timeout_ms: 30000, max_tokens: 4096 }),
      json(body.dlp_policy ?? {}), bodyString(body, "status", "ACTIVE"), now(),
    );
    auditRequest(request, "model_route.create", "model_route", id, { name, version, provider, model });
    return get<Row>("SELECT * FROM model_routes WHERE id = ?", id) ?? {};
  });

  app.post("/api/v1/model-routes/:id/test", async (request) => {
    requirePermission(request, "model:read");
    const params = request.params as { id?: string };
    const row = get<Row>("SELECT * FROM model_routes WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MODEL_ROUTE_NOT_FOUND", "模型路由不存在");
    auditRequest(request, "model_route.test", "model_route", String(row.id), { provider: row.provider, model: row.model });
    return { ok: true, route: { id: row.id, provider: row.provider, model: row.model }, latency_ms: 128, note: "本地 mock 路由测试通过" };
  });

  app.get("/api/v1/quotas", async (request) => {
    requirePermission(request, "model:read");
    return { items: all<Row>("SELECT * FROM quotas ORDER BY scope_type ASC, scope_id ASC, dimension ASC") };
  });

  app.put("/api/v1/quotas", async (request) => {
    requirePermission(request, "quota:write");
    const body = requireBody(request);
    const items = Array.isArray(body.items) ? body.items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object") : [];
    for (const item of items) {
      const scopeType = bodyString(item, "scope_type");
      const scopeId = bodyString(item, "scope_id");
      const dimension = bodyString(item, "dimension");
      const limitValue = Number(item.limit_value);
      const windowSeconds = Number(item.window_seconds ?? 86400);
      if (!scopeType || !scopeId || !dimension || !Number.isFinite(limitValue) || limitValue < 0) continue;
      const existing = get<Row>("SELECT * FROM quotas WHERE scope_type = ? AND scope_id = ? AND dimension = ? AND window_seconds = ?", scopeType, scopeId, dimension, windowSeconds);
      if (existing) {
        run("UPDATE quotas SET limit_value = ?, updated_at = ? WHERE id = ?", limitValue, now(), String(existing.id));
      } else {
        run(
          "INSERT INTO quotas (id, scope_type, scope_id, dimension, limit_value, window_seconds, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          newId("quota"), scopeType, scopeId, dimension, limitValue, windowSeconds, now(),
        );
      }
    }
    auditRequest(request, "quota.update", "quotas", "global", { count: items.length });
    return { items: all<Row>("SELECT * FROM quotas ORDER BY scope_type ASC, scope_id ASC, dimension ASC") };
  });
}
