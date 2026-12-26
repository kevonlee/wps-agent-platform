import type { FastifyInstance } from "fastify";
import { all, get, parseJson } from "../db.js";
import { requirePermission } from "../auth.js";
import { auditRequest } from "../audit.js";
import { apiError, bodyArray, bodyNumber, bodyObject, bodyString, requireBody } from "../http.js";
import { getAllTools } from "../catalog.js";
import { skillManifestFromRow } from "../skills.js";
import {
  activateRelease,
  createAgent,
  createAgentVersion,
  createRelease,
  deleteAgent,
  getAgent,
  getAgentVersion,
  getReleaseDetail,
  listAgentVersions,
  listAgents,
  listReleases,
  rollbackRelease,
  setCanary,
  validateAgentVersion,
  type AgentVersionInput,
} from "../release-service.js";
import { testAgentVersion } from "../agent-runtime.js";

type Row = Record<string, unknown>;

function versionView(row: Row): Row {
  return {
    ...row,
    limits: parseJson(row.limits, {}),
  };
}

export function registerAgentRoutes(app: FastifyInstance): void {
  app.get("/api/v1/agents", async (request) => {
    requirePermission(request, "agent:read");
    const agents = await Promise.all((await listAgents()).map(async (agent) => {
      const versions = await listAgentVersions(String(agent.id));
      return {
        ...agent,
        versions_count: versions.length,
        active_version: versions.find((version) => version.id === agent.active_version_id) ?? versions[0] ?? null,
      };
    }));
    return { items: agents };
  });

  app.post("/api/v1/agents", async (request) => {
    const auth = requirePermission(request, "agent:write");
    const body = requireBody(request);
    const created = await createAgent({
      name: bodyString(body, "name"),
      description: bodyString(body, "description", ""),
      system_prompt: bodyString(body, "system_prompt") || undefined,
      model_route_id: bodyString(body, "model_route_id") || undefined,
      allow_tools: Array.isArray(body.allow_tools) ? bodyArray<string>(body, "allow_tools") : undefined,
      created_by: auth.user.id,
    });
    const versions = await listAgentVersions(String(created.id));
    await auditRequest(request, "agent.create", "agent", String(created.id), {
      name: created.name,
      active_version_id: created.active_version_id,
    });
    return {
      ...created,
      versions_count: versions.length,
      active_version: versions.find((version) => version.id === created.active_version_id) ?? versions[0] ?? null,
    };
  });

  app.delete("/api/v1/agents/:agentId", async (request) => {
    requirePermission(request, "agent:write");
    const params = request.params as { agentId?: string };
    const removed = await deleteAgent(params.agentId ?? "");
    await auditRequest(request, "agent.delete", "agent", String(removed.id), { name: removed.name });
    return { ok: true };
  });

  app.get("/api/v1/agents/:agentId", async (request) => {
    requirePermission(request, "agent:read");
    const params = request.params as { agentId?: string };
    const agent = await getAgent(params.agentId ?? "");
    const versions = (await listAgentVersions(String(agent.id))).map(versionView);
    const current = versions.find((version) => version.id === agent.active_version_id) ?? versions[0] ?? null;
    const bindings = current ? {
      mcp_server_ids: (await all<{ mcp_server_id: string }>("SELECT mcp_server_id FROM agent_version_mcp WHERE agent_version_id = ?", String(current.id))).map((row) => row.mcp_server_id),
      skill_ids: (await all<{ skill_package_id: string }>("SELECT skill_package_id FROM agent_version_skills WHERE agent_version_id = ?", String(current.id))).map((row) => row.skill_package_id),
      plugin_ids: (await all<{ plugin_id: string }>("SELECT plugin_id FROM agent_version_plugins WHERE agent_version_id = ?", String(current.id))).map((row) => row.plugin_id),
    } : { mcp_server_ids: [], skill_ids: [], plugin_ids: [] };
    const [modelRoutes, mcpServers, skills, plugins] = await Promise.all([
      all<Row>("SELECT * FROM model_routes ORDER BY created_at ASC"),
      all<Row>("SELECT id, name, version, domains, status, health, tools_snapshot FROM mcp_servers ORDER BY created_at ASC"),
      all<Row>("SELECT id, name, version, description, review_status, status, manifest FROM skill_packages WHERE review_status = 'APPROVED' AND status != 'DISABLED'"),
      all<Row>("SELECT id, name, version, description, trust_level, status FROM pi_plugins WHERE status = 'ENABLED'"),
    ]);
    return {
      agent,
      versions,
      current_version: current,
      bindings,
      catalog: {
        tools: getAllTools(),
        model_routes: modelRoutes,
        mcp_servers: mcpServers.map((row) => {
          const tools = parseJson<unknown[]>(row.tools_snapshot, []);
          return {
            id: row.id,
            name: row.name,
            version: row.version,
            domains: parseJson(row.domains, []),
            status: row.status,
            health: row.health,
            tool_count: Array.isArray(tools) ? tools.length : 0,
          };
        }),
        skills: skills.map((row) => {
          const manifest = skillManifestFromRow(row);
          return {
            id: row.id,
            name: row.name,
            version: row.version,
            description: row.description,
            review_status: row.review_status,
            status: row.status,
            runtime: manifest.runtime,
            scripts: manifest.scripts,
            scripts_count: manifest.scripts.length,
            requirements: manifest.requirements,
          };
        }),
        plugins,
      },
    };
  });

  app.get("/api/v1/agents/:agentId/versions", async (request) => {
    requirePermission(request, "agent:read");
    const params = request.params as { agentId?: string };
    await getAgent(params.agentId ?? "");
    return { items: (await listAgentVersions(params.agentId ?? "")).map(versionView) };
  });

  app.post("/api/v1/agents/:agentId/versions", async (request) => {
    const auth = requirePermission(request, "agent:write");
    const params = request.params as { agentId?: string };
    const body = requireBody(request);
    const input: AgentVersionInput = {
      system_prompt: bodyString(body, "system_prompt") || undefined,
      model_route_id: bodyString(body, "model_route_id") || undefined,
      tool_policy_id: bodyString(body, "tool_policy_id") || undefined,
      allow_tools: Array.isArray(body.allow_tools) ? bodyArray<string>(body, "allow_tools") : undefined,
      deny_tools: Array.isArray(body.deny_tools) ? bodyArray<string>(body, "deny_tools") : undefined,
      skill_ids: Array.isArray(body.skill_ids) ? bodyArray<string>(body, "skill_ids") : undefined,
      plugin_ids: Array.isArray(body.plugin_ids) ? bodyArray<string>(body, "plugin_ids") : undefined,
      mcp_server_ids: Array.isArray(body.mcp_server_ids) ? bodyArray<string>(body, "mcp_server_ids") : undefined,
      limits: body.limits !== undefined ? bodyObject(body, "limits") : undefined,
      created_by: auth.user.id,
    };
    const version = await createAgentVersion(params.agentId ?? "", input);
    await auditRequest(request, "agent.version.create", "agent_version", String(version.id), { agent_id: params.agentId, version: version.version });
    return versionView(version);
  });

  app.get("/api/v1/agents/:agentId/versions/:version", async (request) => {
    requirePermission(request, "agent:read");
    const params = request.params as { agentId?: string; version?: string };
    const version = await getAgentVersion(params.agentId ?? "", params.version ?? "");
    const policy = await get<Row>("SELECT * FROM tool_policies WHERE id = ?", String(version.tool_policy_id));
    const [mcpIds, skillIds, pluginIds] = await Promise.all([
      all<{ mcp_server_id: string }>("SELECT mcp_server_id FROM agent_version_mcp WHERE agent_version_id = ?", String(version.id)),
      all<{ skill_package_id: string }>("SELECT skill_package_id FROM agent_version_skills WHERE agent_version_id = ?", String(version.id)),
      all<{ plugin_id: string }>("SELECT plugin_id FROM agent_version_plugins WHERE agent_version_id = ?", String(version.id)),
    ]);
    return {
      ...versionView(version),
      tool_policy: policy ? {
        ...policy,
        allowlist: parseJson(policy.allowlist, []),
        denylist: parseJson(policy.denylist, []),
        approval_rules: parseJson(policy.approval_rules, {}),
        limits: parseJson(policy.limits, {}),
      } : null,
      mcp_server_ids: mcpIds.map((row) => row.mcp_server_id),
      skill_ids: skillIds.map((row) => row.skill_package_id),
      plugin_ids: pluginIds.map((row) => row.plugin_id),
    };
  });

  app.post("/api/v1/agents/:agentId/versions/:version/validate", async (request) => {
    requirePermission(request, "agent:write");
    const params = request.params as { agentId?: string; version?: string };
    const result = await validateAgentVersion(params.agentId ?? "", params.version ?? "");
    await auditRequest(request, "agent.version.validate", "agent_version", `${params.agentId}:${params.version}`, { ok: result.ok });
    return result;
  });

  app.post("/api/v1/agents/:agentId/versions/:version/test", async (request) => {
    requirePermission(request, "agent:test");
    const params = request.params as { agentId?: string; version?: string };
    const version = await getAgentVersion(params.agentId ?? "", params.version ?? "");
    const body = requireBody(request);
    const message = bodyString(body, "message").trim();
    if (!message) throw apiError(422, "MESSAGE_REQUIRED", "请输入测试消息");
    const result = await testAgentVersion({
      agentVersionId: String(version.id),
      message,
      userId: request.auth?.user.wps_user_id ?? undefined,
    });
    await auditRequest(request, "agent.version.test", "agent_version", String(version.id), { message_preview: message.slice(0, 80) });
    return result;
  });

  app.get("/api/v1/config-releases", async (request) => {
    requirePermission(request, "release:read");
    return { items: await listReleases() };
  });

  app.post("/api/v1/config-releases", async (request) => {
    const auth = requirePermission(request, "release:publish");
    const body = requireBody(request);
    const agentVersionId = bodyString(body, "agent_version_id");
    if (!agentVersionId) throw apiError(422, "AGENT_VERSION_REQUIRED", "缺少 agent_version_id");
    const release = await createRelease({
      agent_version_id: agentVersionId,
      app_ref: bodyString(body, "app_ref") || undefined,
      notes: bodyString(body, "notes", ""),
      created_by: auth.user.id,
    });
    await auditRequest(request, "release.create", "config_release", String(release.id), { agent_version_id: agentVersionId });
    return release;
  });

  app.get("/api/v1/config-releases/:releaseId", async (request) => {
    requirePermission(request, "release:read");
    const params = request.params as { releaseId?: string };
    return getReleaseDetail(params.releaseId ?? "");
  });

  app.post("/api/v1/config-releases/:releaseId/canary", async (request) => {
    requirePermission(request, "release:publish");
    const params = request.params as { releaseId?: string };
    const body = requireBody(request);
    const percent = bodyNumber(body, "percent", 0);
    const result = await setCanary(params.releaseId ?? "", percent, request.auth?.user.id ?? "system");
    await auditRequest(request, "release.canary", "config_release", params.releaseId ?? "", { percent });
    return result;
  });

  app.post("/api/v1/config-releases/:releaseId/activate", async (request) => {
    requirePermission(request, "release:publish");
    const params = request.params as { releaseId?: string };
    const result = await activateRelease(params.releaseId ?? "", request.auth?.user.id ?? "system");
    await auditRequest(request, "release.activate", "config_release", params.releaseId ?? "", {});
    return result;
  });

  app.post("/api/v1/config-releases/:releaseId/rollback", async (request) => {
    requirePermission(request, "release:rollback");
    const params = request.params as { releaseId?: string };
    const result = await rollbackRelease(params.releaseId, request.auth?.user.id ?? "system");
    await auditRequest(request, "release.rollback", "config_release", String(result.id), {});
    return result;
  });

  app.post("/api/v1/agents/:agentId/versions/:version/rollback", async (request) => {
    requirePermission(request, "release:rollback");
    const params = request.params as { agentId?: string; version?: string };
    const version = await getAgentVersion(params.agentId ?? "", params.version ?? "");
    const release = await get<{ id: string }>("SELECT id FROM config_releases WHERE agent_version_id = ? ORDER BY release_no DESC LIMIT 1", String(version.id));
    if (!release) throw apiError(404, "RELEASE_NOT_FOUND", "该 Agent 版本还没有发布记录");
    const result = await rollbackRelease(release.id, request.auth?.user.id ?? "system");
    await auditRequest(request, "release.rollback", "config_release", String(result.id), { agent_version_id: version.id });
    return result;
  });
}
