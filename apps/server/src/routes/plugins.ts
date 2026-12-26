import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { all, get, json, newId, now, parseJson, run } from "../db.js";
import { requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyArray, bodyBool, bodyObject, bodyString, requireBody } from "../http.js";
import { env } from "../env.js";
import { getToolsForDomains, sha256 } from "../catalog.js";
import { emitRuntimeChanged, enqueueOutbox } from "../events.js";
import { CLI_TOOL_ALIASES, listCliMcpTools } from "../mcp-cli.js";
import { deleteObject, getObjectBuffer, putObject, keyFromRef } from "../storage.js";
import { modelHealth } from "../model.js";
import { deleteSecret, fingerprintSecret, setSecret } from "../vault.js";
import {
  extractSkillArchive,
  parseSkillPackage,
  skillManifestFromRow,
  SkillValidationError,
  SKILL_MAX_UPLOAD_BYTES,
} from "../skills.js";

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

const MODEL_LIMIT_RANGES: Record<string, [number, number]> = {
  max_tokens: [256, 524288],
  timeout_ms: [1000, 600000],
  max_concurrency: [1, 1000],
  context_window: [1024, 2_000_000],
};

function modelRouteStatus(value: unknown, fallback = "ACTIVE"): "ACTIVE" | "DISABLED" {
  if (value === undefined) return fallback === "DISABLED" ? "DISABLED" : "ACTIVE";
  if (value === "ACTIVE" || value === "DISABLED") return value;
  throw apiError(422, "INVALID_MODEL_ROUTE_STATUS", "status 必须是 ACTIVE 或 DISABLED");
}

function modelRouteLimitsInput(value: unknown, existing: Record<string, unknown>): Record<string, unknown> {
  if (value === undefined) return existing;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw apiError(422, "INVALID_MODEL_LIMITS", "limits 必须是对象");
  }
  const result: Record<string, unknown> = { ...existing };
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (raw === undefined || raw === null || raw === "") continue;
    const range = MODEL_LIMIT_RANGES[key];
    if (!range) {
      result[key] = raw;
      continue;
    }
    const parsed = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < range[0] || parsed > range[1]) {
      throw apiError(422, "INVALID_MODEL_LIMITS", `${key} 必须是 ${range[0]}-${range[1]} 的整数`);
    }
    result[key] = parsed;
  }
  return result;
}

function modelRouteFallbacksInput(value: unknown, existing: unknown[]): unknown[] {
  if (value === undefined) return existing;
  if (!Array.isArray(value)) throw apiError(422, "INVALID_MODEL_FALLBACKS", "fallbacks 必须是数组");
  return value;
}

function modelRouteApiKeyInput(body: Record<string, unknown>): string | undefined {
  const raw = body.api_key;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw apiError(422, "INVALID_MODEL_API_KEY", "api_key 必须是字符串");
  const value = raw.trim();
  if (!value) return undefined;
  if (value.length < 6 || value.length > 4096) throw apiError(422, "INVALID_MODEL_API_KEY", "api_key 长度必须在 6-4096 之间");
  return value;
}

async function saveModelRouteApiKey(ref: string, routeName: string, apiKey: string): Promise<string> {
  const fingerprint = fingerprintSecret(apiKey);
  await setSecret(ref, apiKey);
  await run(
    `INSERT INTO secrets (name, purpose, fingerprint, status, updated_at)
     VALUES (?, ?, ?, 'ACTIVE', ?)
     ON CONFLICT (name) DO UPDATE SET purpose = EXCLUDED.purpose, fingerprint = EXCLUDED.fingerprint, status = 'ACTIVE', updated_at = EXCLUDED.updated_at`,
    ref, `模型路由 ${routeName} API Key`, fingerprint, now(),
  );
  return fingerprint;
}

async function removeModelRouteApiKey(ref: string): Promise<void> {
  if (!ref) return;
  await deleteSecret(ref).catch(() => undefined);
  await run("DELETE FROM secrets WHERE name = ?", ref);
}

function modelRouteView(row: Row, usedByReleases: number): Row {
  const { api_key_ref: apiKeyRef, ...rest } = row;
  return {
    ...rest,
    has_api_key: Boolean(apiKeyRef),
    api_key_fingerprint: String(row.api_key_fingerprint ?? ""),
    fallbacks: parseJson(row.fallbacks, []),
    limits: parseJson(row.limits, {}),
    dlp_policy: parseJson(row.dlp_policy, {}),
    used_by_releases: usedByReleases,
  };
}

async function activeReleaseCountForRoute(routeId: string): Promise<number> {
  const used = await get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM config_releases WHERE status = 'ACTIVE' AND model_route_id = ?",
    routeId,
  );
  return Number(used?.count ?? 0);
}

async function skillView(row: Row): Promise<Row> {
  const used = await get<{ count: number }>(
    "SELECT COUNT(*) AS count FROM config_releases WHERE status = 'ACTIVE' AND skill_ids LIKE ?",
    `%${String(row.id)}%`,
  );
  const manifest = skillManifestFromRow(row);
  return {
    ...row,
    manifest,
    runtime: manifest.runtime,
    scripts: manifest.scripts,
    requirements: manifest.requirements,
    files: manifest.files,
    instructions: manifest.instructions,
    instructions_chars: manifest.instructions_chars,
    instructions_truncated: manifest.instructions_truncated,
    used_by_releases: Number(used?.count ?? 0),
  };
}

export function registerPluginRoutes(app: FastifyInstance): void {
  // ---------- MCP servers ----------
  app.get("/api/v1/mcp-servers", async (request) => {
    requirePermission(request, "plugin:read");
    const items = (await all<Row>("SELECT * FROM mcp_servers ORDER BY created_at ASC")).map((row) => {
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
    const existing = await get<Row>("SELECT * FROM mcp_servers WHERE name = ? AND version = ?", name, version);
    if (existing) throw apiError(409, "MCP_VERSION_EXISTS", "同名版本已存在");
    const domains = Array.isArray(body.domains) ? bodyArray<string>(body, "domains") : [];
    const tools = getToolsForDomains(domains);
    const id = newId("mcp");
    const createdAt = now();
    await run(
      `INSERT INTO mcp_servers
        (id, name, version, transport, command, args, url, env_refs, domains, exposure, timeout_ms, schema_hash, tools_snapshot, status, health, last_checked_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ENABLED', 'HEALTHY', ?, ?, ?)`,
      id, name, version, bodyString(body, "transport", "stdio"), bodyString(body, "command", "wps365-cli"),
      json(Array.isArray(body.args) ? body.args : ["mcp", "serve", "--domains", domains.join(",")]),
      bodyString(body, "url", ""), json(bodyObject(body, "env_refs")), json(domains),
      bodyString(body, "exposure", "deferred"), num(body.timeout_ms, 30000),
      sha256(JSON.stringify(tools)), json(tools), now(), createdAt, createdAt,
    );
    await auditRequest(request, "mcp.create", "mcp_server", id, { name, version, domains, tools: tools.length });
    emitRuntimeChanged();
    return mcpView(await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", id) ?? {});
  });

  app.get("/api/v1/mcp-servers/:id", async (request) => {
    requirePermission(request, "plugin:read");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    const view = mcpView(row);
    return {
      ...view,
      tool_count: Array.isArray(view.tools_snapshot) ? view.tools_snapshot.length : 0,
      used_by_releases: await all<Row>("SELECT id, release_no, status FROM config_releases WHERE mcp_ids LIKE ? ORDER BY release_no DESC", `%${String(row.id)}%`),
    };
  });

  app.put("/api/v1/mcp-servers/:id", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    const body = requireBody(request);
    const domains = Array.isArray(body.domains) ? bodyArray<string>(body, "domains") : parseJson<string[]>(row.domains, []);
    const tools = Array.isArray(body.domains) ? getToolsForDomains(domains) : parseJson<unknown[]>(row.tools_snapshot, []);
    await run(
      `UPDATE mcp_servers SET name = ?, version = ?, transport = ?, command = ?, args = ?, url = ?, domains = ?, exposure = ?, timeout_ms = ?, tools_snapshot = ?, schema_hash = ?, updated_at = ? WHERE id = ?`,
      bodyString(body, "name", String(row.name)), bodyString(body, "version", String(row.version)),
      bodyString(body, "transport", String(row.transport)), bodyString(body, "command", String(row.command)),
      JSON.stringify(body.args !== undefined ? body.args : parseJson(row.args, [])),
      bodyString(body, "url", String(row.url)), json(domains),
      bodyString(body, "exposure", String(row.exposure)), num(body.timeout_ms, Number(row.timeout_ms)),
      json(tools), sha256(JSON.stringify(tools)), now(), String(row.id),
    );
    await auditRequest(request, "mcp.update", "mcp_server", String(row.id), { domains });
    emitRuntimeChanged();
    return mcpView(await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  app.get("/api/v1/mcp-servers/:id/tools", async (request) => {
    requirePermission(request, "plugin:read");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT tools_snapshot, domains, status FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    return { items: parseJson(row.tools_snapshot, []), domains: parseJson(row.domains, []), status: row.status };
  });

  app.post("/api/v1/mcp-servers/:id/validate", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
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
    const cli = await listCliMcpTools(domains);
    const realNames = new Set(cli.tools.map((tool) => tool.name));
    const expected = tools.map((tool) => {
      const record = tool as unknown as Record<string, unknown>;
      return str(record.cli_name) || CLI_TOOL_ALIASES[tool.name] || tool.name;
    });
    const missing = expected.filter((name) => !realNames.has(name));
    checks.push({
      name: "cli_mcp_tools",
      ok: cli.ok && missing.length === 0,
      message: cli.ok
        ? `wps365-cli tools/list 返回 ${cli.tools.length} 个工具${missing.length ? `，缺少工具：${missing.join(", ")}` : "，工具清单全部存在"}`
        : `wps365-cli 校验失败：${cli.error ?? "unknown"}`,
    });
    const cliSummary = {
      mode: "cli",
      ok: cli.ok,
      tools_count: cli.tools.length,
      tools_sample: cli.tools.slice(0, 8).map((tool) => tool.name),
      missing,
      duration_ms: cli.duration_ms,
      error: cli.error,
    };
    const ok = checks.every((check) => check.ok);
    await run(
      "UPDATE mcp_servers SET tools_snapshot = ?, schema_hash = ?, health = ?, last_checked_at = ?, updated_at = ? WHERE id = ?",
      json(tools), hash, ok ? "HEALTHY" : "DEGRADED", now(), now(), String(row.id),
    );
    await auditRequest(request, "mcp.validate", "mcp_server", String(row.id), { tools: tools.length, added, removed, cli: cliSummary });
    return { ok, checks, tools, diff: { added, removed }, cli: cliSummary };
  });

  app.post("/api/v1/mcp-servers/:id/disable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    await run("UPDATE mcp_servers SET status = 'DISABLED', updated_at = ? WHERE id = ?", now(), String(row.id));
    await auditRequest(request, "mcp.disable", "mcp_server", String(row.id), { reason: "emergency kill switch via console" });
    await enqueueOutbox({ topic: "platform.config.changed", eventType: "config.mcp_disabled", key: String(row.id), payload: { mcp_server_id: row.id, status: "DISABLED" } });
    emitRuntimeChanged();
    return mcpView(await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/mcp-servers/:id/enable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    await run("UPDATE mcp_servers SET status = 'ENABLED', health = 'HEALTHY', updated_at = ? WHERE id = ?", now(), String(row.id));
    await auditRequest(request, "mcp.enable", "mcp_server", String(row.id), {});
    emitRuntimeChanged();
    return mcpView(await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/mcp-servers/:id/reload", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MCP_NOT_FOUND", "MCP 服务不存在");
    await run("UPDATE mcp_servers SET health = 'HEALTHY', last_checked_at = ?, updated_at = ? WHERE id = ?", now(), now(), String(row.id));
    await auditRequest(request, "mcp.reload", "mcp_server", String(row.id), {});
    return mcpView(await get<Row>("SELECT * FROM mcp_servers WHERE id = ?", String(row.id)) ?? {});
  });

  // ---------- Skills ----------
  app.get("/api/v1/skills", async (request) => {
    requirePermission(request, "plugin:read");
    const rows = await all<Row>("SELECT * FROM skill_packages ORDER BY created_at DESC");
    return { items: await Promise.all(rows.map(skillView)) };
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
    if (buffer.length > SKILL_MAX_UPLOAD_BYTES) throw apiError(413, "FILE_TOO_LARGE", "文件超过 10MB 限制");
    await putObject(`skills/uploads/${uploadId}.bin`, buffer, "application/octet-stream");
    return { ok: true, upload_id: uploadId, size_bytes: buffer.length, checksum: sha256(buffer) };
  });

  app.post("/api/v1/skills", async (request) => {
    const auth = requirePermission(request, "plugin:manage");
    const body = requireBody(request);
    const uploadId = bodyString(body, "upload_id");
    let sourceRef = bodyString(body, "source_ref", "");
    let fileBuffer: Buffer | undefined;
    let uploadKey = "";
    if (uploadId) {
      if (!/^[A-Za-z0-9-]+$/.test(uploadId)) throw apiError(400, "INVALID_UPLOAD_ID", "上传 ID 非法");
      uploadKey = `skills/uploads/${uploadId}.bin`;
      try {
        fileBuffer = await getObjectBuffer(uploadKey);
      } catch {
        throw apiError(404, "UPLOAD_NOT_FOUND", "上传文件不存在或已过期");
      }
    } else if (sourceRef) {
      try {
        fileBuffer = await getObjectBuffer(keyFromRef(sourceRef));
      } catch {
        throw apiError(404, "SKILL_PACKAGE_NOT_FOUND", "Skill 包源文件不存在");
      }
    } else {
      throw apiError(422, "UPLOAD_REQUIRED", "请先上传 Skill 包（ZIP 或 SKILL.md）");
    }
    let parsed: ReturnType<typeof parseSkillPackage>;
    try {
      parsed = parseSkillPackage(fileBuffer, {
        name: bodyString(body, "name").trim(),
        version: bodyString(body, "version").trim(),
        description: bodyString(body, "description").trim(),
      });
    } catch (error) {
      if (uploadKey) await deleteObject(uploadKey).catch(() => undefined);
      if (error instanceof SkillValidationError) throw apiError(422, error.code, error.message);
      throw error;
    }
    const { manifest, checksum } = parsed;
    const existing = await get<Row>("SELECT * FROM skill_packages WHERE name = ? AND version = ?", manifest.name, manifest.version);
    if (existing) {
      if (uploadKey) await deleteObject(uploadKey).catch(() => undefined);
      throw apiError(409, "SKILL_VERSION_EXISTS", "同名版本已存在");
    }
    const id = newId("skill");
    const extension = manifest.format === "zip" ? "zip" : "md";
    if (uploadKey) {
      sourceRef = await putObject(
        `skills/packages/${id}.${extension}`,
        fileBuffer,
        manifest.format === "zip" ? "application/zip" : "text/markdown; charset=utf-8",
      );
      await deleteObject(uploadKey).catch(() => undefined);
    } else if (!sourceRef) {
      sourceRef = `s3://${env.s3.bucket}/skills/packages/${id}.${extension}`;
    }
    await run(
      `INSERT INTO skill_packages
        (id, name, version, description, manifest, checksum, source_ref, size_bytes, scan_status, review_status, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', 'PENDING', 'UPLOADED', ?, ?)`,
      id, manifest.name, manifest.version, manifest.description, json(manifest), checksum, sourceRef, fileBuffer.length, auth.user.id, now(),
    );
    await auditRequest(request, "skill.create", "skill_package", id, {
      name: manifest.name,
      version: manifest.version,
      checksum,
      size_bytes: fileBuffer.length,
      runtime: manifest.runtime,
      scripts: manifest.scripts.length,
    });
    emitRuntimeChanged();
    return skillView(await get<Row>("SELECT * FROM skill_packages WHERE id = ?", id) ?? {});
  });

  app.get("/api/v1/skills/:id", async (request) => {
    requirePermission(request, "plugin:read");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    return {
      ...(await skillView(row)),
      used_by_releases: await all<Row>("SELECT id, release_no, status FROM config_releases WHERE skill_ids LIKE ? ORDER BY release_no DESC", `%${String(row.id)}%`),
    };
  });

  app.post("/api/v1/skills/:id/scan", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    const size = Number(row.size_bytes ?? 0);
    const manifest = skillManifestFromRow(row);
    let archive: Buffer | undefined;
    let objectOk = false;
    if (typeof row.source_ref === "string" && row.source_ref.startsWith("s3://")) {
      try {
        archive = await getObjectBuffer(keyFromRef(row.source_ref));
        objectOk = true;
      } catch {
        objectOk = false;
      }
    }
    const checksumOk = archive !== undefined && (!row.checksum || sha256(archive) === String(row.checksum));
    let archiveOk = Boolean(archive);
    let archiveMessage = archive ? "Skill 包可读取" : "Skill 包不可读取";
    if (archive) {
      try {
        extractSkillArchive(manifest, archive);
        archiveMessage = manifest.format === "zip" ? `ZIP 包校验通过（${manifest.files.length} 个文件）` : "SKILL.md 可读取";
      } catch (error) {
        archiveOk = false;
        archiveMessage = error instanceof Error ? error.message : String(error);
      }
    }
    const scriptsOk = manifest.runtime === "prompt"
      || (manifest.scripts.length > 0
        && manifest.scripts.every((script) => manifest.files.some((file) => file.path === script))
        && archive?.length !== undefined);
    const checks = [
      { name: "size_limit", ok: size <= SKILL_MAX_UPLOAD_BYTES, message: `包大小 ${size} 字节` },
      { name: "object_storage", ok: objectOk && checksumOk, message: !objectOk ? "对象存储文件不可读取" : checksumOk ? "对象存储文件可读取且校验和匹配" : "对象存储文件校验和不匹配" },
      { name: "package_format", ok: archiveOk, message: archiveMessage },
      { name: "manifest", ok: manifest.has_skill_md && Boolean(manifest.name) && Boolean(manifest.instructions), message: manifest.instructions_truncated ? `SKILL.md 可解析（指令已截断为 ${manifest.instructions.length} 字符）` : `SKILL.md 可解析（${manifest.instructions.length} 字符指令）` },
      { name: "python_scripts", ok: scriptsOk, message: manifest.runtime === "python" ? `Python 脚本 ${manifest.scripts.length} 个` : "Prompt 指令型 Skill，无 Python 脚本" },
      { name: "requirements", ok: true, message: manifest.requirements.length ? `记录依赖 ${manifest.requirements.length} 项；请确认 SKILL_PYTHON_IMAGE 已安装对应依赖（运行阶段不自动 pip install）` : "无第三方依赖声明；Runner 使用管理员维护的镜像" },
    ];
    const passed = checks.every((check) => check.ok);
    await run("UPDATE skill_packages SET scan_status = ? WHERE id = ?", passed ? "PASSED" : "FAILED", String(row.id));
    await auditRequest(request, "skill.scan", "skill_package", String(row.id), { passed, size_bytes: size, runtime: manifest.runtime, scripts: manifest.scripts.length, checks });
    return {
      ok: passed,
      scan_status: passed ? "PASSED" : "FAILED",
      checks,
    };
  });

  app.post("/api/v1/skills/:id/approve", async (request) => {
    const auth = requirePermission(request, "plugin:approve");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    if (row.scan_status !== "PASSED") throw apiError(409, "SCAN_REQUIRED", "请先完成并通过扫描");
    await run(
      "UPDATE skill_packages SET review_status = 'APPROVED', status = 'ENABLED', reviewed_by = ?, reviewed_at = ? WHERE id = ?",
      auth.user.id, now(), String(row.id),
    );
    await auditRequest(request, "skill.approve", "skill_package", String(row.id), { name: row.name, version: row.version });
    emitRuntimeChanged();
    return skillView(await get<Row>("SELECT * FROM skill_packages WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/skills/:id/disable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    await run("UPDATE skill_packages SET status = 'DISABLED' WHERE id = ?", String(row.id));
    await auditRequest(request, "skill.disable", "skill_package", String(row.id), {});
    emitRuntimeChanged();
    return skillView(await get<Row>("SELECT * FROM skill_packages WHERE id = ?", String(row.id)) ?? {});
  });

  app.post("/api/v1/skills/:id/enable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM skill_packages WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "SKILL_NOT_FOUND", "Skill 不存在");
    if (row.review_status !== "APPROVED") throw apiError(409, "SKILL_NOT_APPROVED", "未审核通过的 Skill 不能启用");
    await run("UPDATE skill_packages SET status = 'ENABLED' WHERE id = ?", String(row.id));
    await auditRequest(request, "skill.enable", "skill_package", String(row.id), {});
    emitRuntimeChanged();
    return skillView(await get<Row>("SELECT * FROM skill_packages WHERE id = ?", String(row.id)) ?? {});
  });

  // ---------- Pi plugins ----------
  app.get("/api/v1/plugins", async (request) => {
    requirePermission(request, "plugin:read");
    const items = (await all<Row>("SELECT * FROM pi_plugins ORDER BY created_at DESC")).map((row) => ({ ...row, manifest: parseJson(row.manifest, {}) }));
    return { items };
  });

  app.post("/api/v1/plugins", async (request) => {
    const auth = requirePermission(request, "plugin:manage");
    const body = requireBody(request);
    const name = bodyString(body, "name").trim();
    const version = bodyString(body, "version", "1.0.0").trim();
    const signature = bodyString(body, "signature").trim();
    if (!name || !signature) throw apiError(422, "PLUGIN_FIELDS_REQUIRED", "名称和签名不能为空");
    const existing = await get<Row>("SELECT * FROM pi_plugins WHERE name = ? AND version = ?", name, version);
    if (existing) throw apiError(409, "PLUGIN_VERSION_EXISTS", "同名版本已存在");
    const id = newId("plugin");
    await run(
      `INSERT INTO pi_plugins (id, name, version, description, manifest, checksum, signature, trust_level, compatibility, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'signed', ?, 'ENABLED', ?, ?)`,
      id, name, version, bodyString(body, "description", ""), json(bodyObject(body, "manifest")),
      bodyString(body, "checksum", sha256(`${name}:${version}`)), signature,
      bodyString(body, "compatibility", "pi-agent-core 1.11"), auth.user.id, now(),
    );
    await auditRequest(request, "plugin.register", "pi_plugin", id, { name, version });
    emitRuntimeChanged();
    return await get<Row>("SELECT * FROM pi_plugins WHERE id = ?", id) ?? {};
  });

  app.post("/api/v1/plugins/:id/disable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM pi_plugins WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "PLUGIN_NOT_FOUND", "插件不存在");
    await run("UPDATE pi_plugins SET status = 'DISABLED' WHERE id = ?", String(row.id));
    await auditRequest(request, "plugin.disable", "pi_plugin", String(row.id), {});
    emitRuntimeChanged();
    return await get<Row>("SELECT * FROM pi_plugins WHERE id = ?", String(row.id)) ?? {};
  });

  app.post("/api/v1/plugins/:id/enable", async (request) => {
    requirePermission(request, "plugin:manage");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM pi_plugins WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "PLUGIN_NOT_FOUND", "插件不存在");
    await run("UPDATE pi_plugins SET status = 'ENABLED' WHERE id = ?", String(row.id));
    await auditRequest(request, "plugin.enable", "pi_plugin", String(row.id), {});
    emitRuntimeChanged();
    return await get<Row>("SELECT * FROM pi_plugins WHERE id = ?", String(row.id)) ?? {};
  });

  // ---------- Models & quotas ----------
  app.get("/api/v1/model-routes", async (request) => {
    requirePermission(request, "model:read");
    const rows = await all<Row>("SELECT * FROM model_routes ORDER BY created_at ASC");
    const items = await Promise.all(rows.map(async (row) =>
      modelRouteView(row, await activeReleaseCountForRoute(String(row.id))),
    ));
    return { items, providers: await all<Row>("SELECT * FROM model_providers ORDER BY name ASC") };
  });

  app.post("/api/v1/model-routes", async (request) => {
    requirePermission(request, "model:write");
    const body = requireBody(request);
    const name = bodyString(body, "name").trim();
    const provider = bodyString(body, "provider").trim();
    const model = bodyString(body, "model").trim();
    if (!name || !provider || !model) throw apiError(422, "MODEL_ROUTE_FIELDS_REQUIRED", "name、provider、model 必填");
    const status = modelRouteStatus(body.status, "ACTIVE");
    const fallbacks = modelRouteFallbacksInput(body.fallbacks, []);
    const limits = modelRouteLimitsInput(body.limits, {
      timeout_ms: 60000,
      max_tokens: env.model.maxTokens,
      max_concurrency: 20,
    });
    const dlpPolicy = body.dlp_policy && typeof body.dlp_policy === "object" && !Array.isArray(body.dlp_policy)
      ? body.dlp_policy as Record<string, unknown>
      : {};
    const maxV = await get<{ max_v: number | null }>("SELECT MAX(version) AS max_v FROM model_routes WHERE name = ?", name);
    const version = Number(maxV?.max_v ?? 0) + 1;
    const id = newId("route");
    const apiKey = modelRouteApiKeyInput(body);
    const apiKeyRef = apiKey ? `model_route_${id}_api_key` : "";
    const apiKeyFingerprint = apiKey ? await saveModelRouteApiKey(apiKeyRef, name, apiKey) : "";
    try {
      await run(
        `INSERT INTO model_routes (id, name, version, provider, model, base_url, fallbacks, limits, dlp_policy, api_key_ref, api_key_fingerprint, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name, version, provider, model, bodyString(body, "base_url", "").trim(),
        json(fallbacks), json(limits), json(dlpPolicy), apiKeyRef, apiKeyFingerprint, status, now(),
      );
    } catch (error) {
      if (apiKeyRef) await removeModelRouteApiKey(apiKeyRef).catch(() => undefined);
      throw error;
    }
    await auditRequest(request, "model_route.create", "model_route", id, { name, version, provider, model, status, limits, has_api_key: Boolean(apiKey) });
    emitRuntimeChanged();
    return modelRouteView(await get<Row>("SELECT * FROM model_routes WHERE id = ?", id) ?? {}, 0);
  });

  app.patch("/api/v1/model-routes/:id", async (request) => {
    requirePermission(request, "model:write");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM model_routes WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MODEL_ROUTE_NOT_FOUND", "模型路由不存在");
    const body = requireBody(request);
    const name = bodyString(body, "name", String(row.name)).trim();
    const provider = bodyString(body, "provider", String(row.provider)).trim();
    const model = bodyString(body, "model", String(row.model)).trim();
    if (!name || !provider || !model) throw apiError(422, "MODEL_ROUTE_FIELDS_REQUIRED", "name、provider、model 必填");
    const status = modelRouteStatus(body.status, String(row.status) === "DISABLED" ? "DISABLED" : "ACTIVE");
    const usedByReleases = await activeReleaseCountForRoute(String(row.id));
    if (status === "DISABLED" && String(row.status) !== "DISABLED" && usedByReleases > 0) {
      throw apiError(409, "MODEL_ROUTE_IN_USE", `该模型路由被 ${usedByReleases} 个生效 Release 引用，请先切换发布路由后再停用`);
    }
    if (name !== String(row.name)) {
      const duplicate = await get<Row>(
        "SELECT id FROM model_routes WHERE name = ? AND version = ? AND id <> ?",
        name, Number(row.version), String(row.id),
      );
      if (duplicate) throw apiError(409, "MODEL_ROUTE_NAME_EXISTS", "同名同版本模型路由已存在");
    }
    const fallbacks = modelRouteFallbacksInput(body.fallbacks, parseJson<unknown[]>(row.fallbacks, []));
    const limits = modelRouteLimitsInput(body.limits, parseJson<Record<string, unknown>>(row.limits, {}));
    const dlpPolicy = body.dlp_policy === undefined
      ? String(row.dlp_policy ?? "{}")
      : json(body.dlp_policy && typeof body.dlp_policy === "object" && !Array.isArray(body.dlp_policy) ? body.dlp_policy : {});
    const clearApiKey = bodyBool(body, "clear_api_key", false);
    const providedApiKey = modelRouteApiKeyInput(body);
    let apiKeyRef = String(row.api_key_ref ?? "");
    let apiKeyFingerprint = String(row.api_key_fingerprint ?? "");
    if (clearApiKey) {
      await removeModelRouteApiKey(apiKeyRef);
      apiKeyRef = "";
      apiKeyFingerprint = "";
    } else if (providedApiKey) {
      if (!apiKeyRef) apiKeyRef = `model_route_${String(row.id)}_api_key`;
      apiKeyFingerprint = await saveModelRouteApiKey(apiKeyRef, name, providedApiKey);
    } else if (apiKeyRef && name !== String(row.name)) {
      await run("UPDATE secrets SET purpose = ?, updated_at = ? WHERE name = ?", `模型路由 ${name} API Key`, now(), apiKeyRef);
    }
    await run(
      `UPDATE model_routes
       SET name = ?, provider = ?, model = ?, base_url = ?, fallbacks = ?, limits = ?, dlp_policy = ?, status = ?, api_key_ref = ?, api_key_fingerprint = ?
       WHERE id = ?`,
      name, provider, model, bodyString(body, "base_url", String(row.base_url ?? "")).trim(),
      json(fallbacks), json(limits), dlpPolicy, status, apiKeyRef, apiKeyFingerprint, String(row.id),
    );
    await auditRequest(request, "model_route.update", "model_route", String(row.id), {
      before: { name: row.name, provider: row.provider, model: row.model, base_url: row.base_url, status: row.status, limits: row.limits, has_api_key: Boolean(row.api_key_ref) },
      after: { name, provider, model, base_url: bodyString(body, "base_url", String(row.base_url ?? "")).trim(), status, limits, has_api_key: Boolean(apiKeyRef) },
      api_key_changed: Boolean(providedApiKey || clearApiKey),
    });
    emitRuntimeChanged();
    const updated = await get<Row>("SELECT * FROM model_routes WHERE id = ?", String(row.id)) ?? {};
    return modelRouteView(updated, await activeReleaseCountForRoute(String(row.id)));
  });

  app.delete("/api/v1/model-routes/:id", async (request) => {
    requirePermission(request, "model:write");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM model_routes WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MODEL_ROUTE_NOT_FOUND", "模型路由不存在");
    const referenced = await get<{ count: number }>("SELECT COUNT(*) AS count FROM config_releases WHERE model_route_id = ?", String(row.id));
    if (Number(referenced?.count ?? 0) > 0) {
      throw apiError(409, "MODEL_ROUTE_IN_USE", `该模型路由被 ${Number(referenced?.count ?? 0)} 个 Release 引用，不能删除；可改为停用`);
    }
    await run("DELETE FROM model_routes WHERE id = ?", String(row.id));
    if (row.api_key_ref) await removeModelRouteApiKey(String(row.api_key_ref));
    await auditRequest(request, "model_route.delete", "model_route", String(row.id), { name: row.name, version: row.version, provider: row.provider, model: row.model, had_api_key: Boolean(row.api_key_ref) });
    emitRuntimeChanged();
    return { ok: true };
  });

  app.post("/api/v1/model-routes/:id/test", async (request) => {
    requirePermission(request, "model:read");
    const params = request.params as { id?: string };
    const row = await get<Row>("SELECT * FROM model_routes WHERE id = ?", params.id ?? "");
    if (!row) throw apiError(404, "MODEL_ROUTE_NOT_FOUND", "模型路由不存在");
    const health = await modelHealth(row);
    await auditRequest(request, "model_route.test", "model_route", String(row.id), { provider: row.provider, model: row.model, ok: health.ok });
    return {
      ok: health.ok,
      route: { id: row.id, provider: row.provider, model: row.model },
      latency_ms: health.latency_ms,
      note: health.ok ? "模型网关连通" : `模型网关不可用：${health.detail}`,
    };
  });

  app.get("/api/v1/quotas", async (request) => {
    requirePermission(request, "model:read");
    return { items: await all<Row>("SELECT * FROM quotas ORDER BY scope_type ASC, scope_id ASC, dimension ASC") };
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
      await run(
        `INSERT INTO quotas (id, scope_type, scope_id, dimension, limit_value, window_seconds, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (scope_type, scope_id, dimension, window_seconds)
         DO UPDATE SET limit_value = EXCLUDED.limit_value, updated_at = EXCLUDED.updated_at`,
        newId("quota"), scopeType, scopeId, dimension, limitValue, windowSeconds, now(),
      );
    }
    await auditRequest(request, "quota.update", "quotas", "global", { count: items.length });
    return { items: await all<Row>("SELECT * FROM quotas ORDER BY scope_type ASC, scope_id ASC, dimension ASC") };
  });
}
