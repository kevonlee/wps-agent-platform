import { createHash } from "node:crypto";
import type { Role } from "@wps-agent/contracts";
import { ROLE_PERMISSIONS } from "@wps-agent/contracts";
import { all, get, json, newId, now, parseJson, run, transaction } from "./db.js";
import { audit } from "./audit.js";
import { emitRuntimeChanged, enqueueOutbox, emitSse } from "./events.js";
import { apiError } from "./http.js";
import { getToolDef } from "./catalog.js";
import { loadReleaseConfig } from "./agent-runtime.js";

type Row = Record<string, unknown>;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function num(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") {
    const parsed = parseJson<unknown>(value, []);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  }
  return [];
}

function object(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  return parseJson<Record<string, unknown>>(value, {});
}

export interface ValidationCheck {
  name: string;
  ok: boolean;
  message: string;
}

export interface AgentVersionInput {
  system_prompt?: string;
  model_route_id?: string;
  tool_policy_id?: string;
  allow_tools?: string[];
  deny_tools?: string[];
  skill_ids?: string[];
  plugin_ids?: string[];
  mcp_server_ids?: string[];
  limits?: Record<string, unknown>;
  created_by?: string;
}

export function listAgents(): Row[] {
  return all<Row>("SELECT * FROM agents ORDER BY created_at ASC");
}

export function listAgentVersions(agentId: string): Row[] {
  return all<Row>("SELECT * FROM agent_versions WHERE agent_id = ? ORDER BY version DESC", agentId);
}

export function getAgent(agentId: string): Row {
  const agent = get<Row>("SELECT * FROM agents WHERE id = ?", agentId);
  if (!agent) throw apiError(404, "AGENT_NOT_FOUND", "Agent 不存在");
  return agent;
}

export function getAgentVersion(agentId: string, versionIdOrNumber: string): Row {
  const numeric = Number(versionIdOrNumber);
  const row = Number.isInteger(numeric)
    ? get<Row>("SELECT * FROM agent_versions WHERE agent_id = ? AND version = ?", agentId, numeric)
    : get<Row>("SELECT * FROM agent_versions WHERE agent_id = ? AND id = ?", agentId, versionIdOrNumber);
  if (!row) throw apiError(404, "AGENT_VERSION_NOT_FOUND", "Agent 版本不存在");
  return row;
}

export function createAgentVersion(agentId: string, input: AgentVersionInput): Row {
  getAgent(agentId);
  const current = get<Row>("SELECT * FROM agent_versions WHERE agent_id = ? ORDER BY version DESC LIMIT 1", agentId);
  const nextVersion = num(current?.version, 0) + 1;
  const versionId = newId("ver");
  const createdAt = now();
  const modelRouteId = input.model_route_id ?? str(current?.model_route_id, "route-demo");
  const modelRoute = get<Row>("SELECT * FROM model_routes WHERE id = ?", modelRouteId);
  if (!modelRoute) throw apiError(422, "MODEL_ROUTE_NOT_FOUND", "模型路由不存在");

  let toolPolicyId = input.tool_policy_id;
  if (!toolPolicyId || input.allow_tools) {
    toolPolicyId = newId("tp");
    const allowlist = input.allow_tools ?? stringArray(get<Row>("SELECT allowlist FROM tool_policies WHERE id = ?", str(current?.tool_policy_id))?.allowlist);
    const denylist = input.deny_tools ?? [];
    const policyCount = num(get<{ count: number }>("SELECT COUNT(*) AS count FROM tool_policies")?.count, 0);
    run(
      `INSERT INTO tool_policies (id, name, version, allowlist, denylist, risk_overrides, approval_rules, limits, created_at)
       VALUES (?, 'agent-policy', ?, ?, ?, '{}', ?, ?, ?)`,
      toolPolicyId, policyCount + 1, json(allowlist), json(denylist),
      json({ write: "require_approval", high_risk: "require_admin_approval" }),
      json({ max_tool_calls_per_run: 8, max_tool_calls_per_user_minute: 20 }),
      createdAt,
    );
  }

  const limits = input.limits ?? {
    max_turns: 8,
    max_tool_calls: 8,
    max_duration_seconds: 600,
    token_budget: 20000,
  };
  const systemPrompt = input.system_prompt ?? str(current?.system_prompt, "你是企业协作 Agent。");

  transaction(() => {
    run(
      `INSERT INTO agent_versions (id, agent_id, version, system_prompt, model_route_id, tool_policy_id, limits, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      versionId, agentId, nextVersion, systemPrompt, modelRouteId, toolPolicyId, json(limits), input.created_by ?? null, createdAt,
    );
    const mcpIds = input.mcp_server_ids?.length
      ? input.mcp_server_ids
      : all<{ id: string }>("SELECT id FROM mcp_servers WHERE status = 'ENABLED' ORDER BY created_at ASC").map((row) => row.id);
    for (const mcpId of mcpIds) {
      run("INSERT OR IGNORE INTO agent_version_mcp (agent_version_id, mcp_server_id) VALUES (?, ?)", versionId, mcpId);
    }
    for (const skillId of input.skill_ids ?? []) {
      run("INSERT OR IGNORE INTO agent_version_skills (agent_version_id, skill_package_id) VALUES (?, ?)", versionId, skillId);
    }
    const pluginIds = input.plugin_ids?.length
      ? input.plugin_ids
      : all<{ id: string }>("SELECT id FROM pi_plugins WHERE status = 'ENABLED'").map((row) => row.id);
    for (const pluginId of pluginIds) {
      run("INSERT OR IGNORE INTO agent_version_plugins (agent_version_id, plugin_id) VALUES (?, ?)", versionId, pluginId);
    }
  });

  return getAgentVersion(agentId, versionId);
}

export function validateAgentVersion(agentId: string, versionIdOrNumber: string): { ok: boolean; checks: ValidationCheck[] } {
  const version = getAgentVersion(agentId, versionIdOrNumber);
  const checks: ValidationCheck[] = [];
  const route = get<Row>("SELECT * FROM model_routes WHERE id = ?", str(version.model_route_id));
  checks.push({
    name: "model_route",
    ok: Boolean(route && route.status === "ACTIVE"),
    message: route ? `模型路由 ${str(route.name)} / ${str(route.model)} 可用` : "模型路由不存在",
  });
  const policy = get<Row>("SELECT * FROM tool_policies WHERE id = ?", str(version.tool_policy_id));
  const allowlist = stringArray(policy?.allowlist);
  const enabledMcp = all<Row>("SELECT * FROM mcp_servers WHERE status = 'ENABLED'");
  const availableTools = new Set<string>();
  for (const server of enabledMcp) {
    const tools = parseJson<unknown>(server.tools_snapshot, []);
    if (!Array.isArray(tools)) continue;
    for (const tool of tools) {
      if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string") availableTools.add(tool.name);
    }
  }
  const missingTools = allowlist.filter((name) => !availableTools.has(name) && !getToolDef(name));
  checks.push({
    name: "tool_allowlist",
    ok: Boolean(policy) && missingTools.length === 0,
    message: !policy ? "工具策略不存在" : missingTools.length ? `工具不在可用 MCP 服务中：${missingTools.join(", ")}` : `工具白名单 ${allowlist.length} 项均可用`,
  });
  const approvalRules = object(policy?.approval_rules);
  const writeTools = allowlist.filter((name) => {
    const def = getToolDef(name);
    return def && (def.risk === "write" || def.risk === "high-risk");
  });
  const writeProtected = writeTools.length === 0 || str(approvalRules.write) === "require_approval";
  checks.push({
    name: "write_approval_policy",
    ok: writeProtected,
    message: writeTools.length
      ? writeProtected ? `写工具 ${writeTools.length} 项已绑定审批策略` : "写工具未配置审批策略"
      : "当前未启用写工具",
  });
  const skills = all<Row>(
    "SELECT s.* FROM skill_packages s JOIN agent_version_skills avs ON avs.skill_package_id = s.id WHERE avs.agent_version_id = ?",
    str(version.id),
  );
  const badSkills = skills.filter((skill) => skill.review_status !== "APPROVED" || skill.status === "DISABLED");
  checks.push({
    name: "skills",
    ok: badSkills.length === 0,
    message: badSkills.length ? `有未审核/停用 Skill：${badSkills.map((skill) => str(skill.name)).join(", ")}` : `Skill ${skills.length} 项已审核`,
  });
  const limits = object(version.limits);
  checks.push({
    name: "limits",
    ok: num(limits.max_turns, 8) > 0 && num(limits.max_tool_calls, 8) > 0,
    message: "运行限额已配置",
  });
  return { ok: checks.every((check) => check.ok), checks };
}

export function getDeploymentSummary(): Row {
  const state = get<Row>("SELECT * FROM deployment_state WHERE id = 1");
  const active = state?.active_release_id ? getReleaseDetail(str(state.active_release_id)) : null;
  const canary = state?.canary_release_id ? getReleaseDetail(str(state.canary_release_id)) : null;
  const app = get<Row>("SELECT * FROM apps WHERE id = '1'");
  const bot = get<Row>("SELECT * FROM bots WHERE id = '1'");
  const activeRunCount = num(get<{ count: number }>("SELECT COUNT(*) AS count FROM runs WHERE status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT')")?.count, 0);
  return {
    state: {
      active_release_id: state?.active_release_id ?? null,
      canary_release_id: state?.canary_release_id ?? null,
      canary_percent: state?.canary_percent ?? 0,
      updated_at: state?.updated_at ?? null,
    },
    active_release: active,
    canary_release: canary,
    app: app ? { ...app, scopes: parseJson(app.scopes, []) } : null,
    bot: bot ? { ...bot, config: parseJson(bot.config, {}) } : null,
    active_runs: activeRunCount,
  };
}

export function getReleaseDetail(releaseId: string): Row {
  const release = get<Row>("SELECT * FROM config_releases WHERE id = ?", releaseId);
  if (!release) throw apiError(404, "RELEASE_NOT_FOUND", "配置发布不存在");
  const agentVersion = get<Row>("SELECT * FROM agent_versions WHERE id = ?", str(release.agent_version_id));
  const agent = agentVersion ? get<Row>("SELECT * FROM agents WHERE id = ?", str(agentVersion.agent_id)) : undefined;
  const policy = get<Row>("SELECT * FROM tool_policies WHERE id = ?", str(release.tool_policy_id));
  const route = get<Row>("SELECT * FROM model_routes WHERE id = ?", str(release.model_route_id));
  const state = get<Row>("SELECT * FROM deployment_state WHERE id = 1");
  const activeRelease = state?.active_release_id ? get<Row>("SELECT * FROM config_releases WHERE id = ?", str(state.active_release_id)) : undefined;
  const diff: Array<{ field: string; from: unknown; to: unknown }> = [];
  if (activeRelease && str(activeRelease.id) !== releaseId) {
    const activePolicy = get<Row>("SELECT allowlist FROM tool_policies WHERE id = ?", str(activeRelease.tool_policy_id));
    const activeAllow = stringArray(activePolicy?.allowlist);
    const newAllow = stringArray(policy?.allowlist);
    const added = newAllow.filter((tool) => !activeAllow.includes(tool));
    const removed = activeAllow.filter((tool) => !newAllow.includes(tool));
    if (added.length) diff.push({ field: "tools_added", from: [], to: added });
    if (removed.length) diff.push({ field: "tools_removed", from: removed, to: [] });
    for (const field of ["agent_version_id", "model_route_id", "mcp_ids", "skill_ids", "plugin_ids"]) {
      const from = activeRelease[field];
      const to = release[field];
      if (JSON.stringify(from) !== JSON.stringify(to)) diff.push({ field, from: parseJson(from, from), to: parseJson(to, to) });
    }
  }
  const validation = agentVersion ? validateAgentVersion(str(agentVersion.agent_id), str(agentVersion.id)) : { ok: false, checks: [] };
  return {
    ...release,
    mcp_ids: stringArray(release.mcp_ids),
    skill_ids: stringArray(release.skill_ids),
    plugin_ids: stringArray(release.plugin_ids),
    app_snapshot: parseJson(release.app_snapshot, {}),
    bot_snapshot: parseJson(release.bot_snapshot, {}),
    agent_version: agentVersion ? { ...agentVersion, limits: parseJson(agentVersion.limits, {}) } : null,
    agent: agent ?? null,
    tool_policy: policy ? { ...policy, allowlist: parseJson(policy.allowlist, []), deny_tools: parseJson(policy.denylist, []), approval_rules: parseJson(policy.approval_rules, {}) } : null,
    model_route: route ?? null,
    validation,
    diff,
    is_active: state?.active_release_id === releaseId,
    is_canary: state?.canary_release_id === releaseId,
  };
}

export function listReleases(): Row[] {
  const state = get<Row>("SELECT * FROM deployment_state WHERE id = 1");
  return all<Row>("SELECT * FROM config_releases ORDER BY release_no DESC").map((release) => ({
    id: release.id,
    release_no: release.release_no,
    status: release.status,
    rollout_percent: release.rollout_percent,
    agent_version_id: release.agent_version_id,
    model_route_id: release.model_route_id,
    mcp_ids: parseJson(release.mcp_ids, []),
    skill_ids: parseJson(release.skill_ids, []),
    plugin_ids: parseJson(release.plugin_ids, []),
    content_hash: release.content_hash,
    notes: release.notes,
    created_by: release.created_by,
    created_at: release.created_at,
    activated_at: release.activated_at,
    rolled_back_at: release.rolled_back_at,
    is_active: state?.active_release_id === release.id,
    is_canary: state?.canary_release_id === release.id,
  }));
}

export function createRelease(input: { agent_version_id: string; notes?: string; created_by: string }): Row {
  const version = get<Row>("SELECT * FROM agent_versions WHERE id = ?", input.agent_version_id);
  if (!version) throw apiError(404, "AGENT_VERSION_NOT_FOUND", "Agent 版本不存在");
  const validation = validateAgentVersion(str(version.agent_id), str(version.id));
  if (!validation.ok) {
    throw apiError(422, "RELEASE_VALIDATION_FAILED", "配置校验未通过", { checks: validation.checks });
  }
  const policy = get<Row>("SELECT * FROM tool_policies WHERE id = ?", str(version.tool_policy_id));
  const route = get<Row>("SELECT * FROM model_routes WHERE id = ?", str(version.model_route_id));
  const mcpIds = all<{ mcp_server_id: string }>("SELECT mcp_server_id FROM agent_version_mcp WHERE agent_version_id = ?", str(version.id)).map((row) => row.mcp_server_id);
  const skillIds = all<{ skill_package_id: string }>("SELECT skill_package_id FROM agent_version_skills WHERE agent_version_id = ?", str(version.id)).map((row) => row.skill_package_id);
  const pluginIds = all<{ plugin_id: string }>("SELECT plugin_id FROM agent_version_plugins WHERE agent_version_id = ?", str(version.id)).map((row) => row.plugin_id);
  const app = get<Row>("SELECT * FROM apps WHERE id = '1'");
  const bot = get<Row>("SELECT * FROM bots WHERE id = '1'");
  const appSnapshot = app ? {
    app_id: app.app_id,
    callback_url: app.callback_url,
    scopes: parseJson(app.scopes, []),
    secret_ref: app.secret_ref,
    encrypt_key_ref: app.encrypt_key_ref,
  } : {};
  const botSnapshot = bot ? {
    bot_id: bot.bot_id,
    name: bot.name,
    visibility: bot.visibility,
    config: parseJson(bot.config, {}),
    config_version: bot.config_version,
  } : {};
  const contentHash = createHash("sha256")
    .update(JSON.stringify({ agentVersionId: version.id, toolPolicyId: policy?.id, modelRouteId: route?.id, mcpIds, skillIds, pluginIds, appSnapshot, botSnapshot }))
    .digest("hex");
  const nextNo = num(get<{ max_no: number | null }>("SELECT MAX(release_no) AS max_no FROM config_releases")?.max_no, 0) + 1;
  const id = newId("rel");
  const createdAt = now();
  run(
    `INSERT INTO config_releases
      (id, release_no, agent_version_id, tool_policy_id, model_route_id, mcp_ids, skill_ids, plugin_ids, app_snapshot, bot_snapshot, content_hash, status, rollout_percent, notes, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'CANDIDATE', 0, ?, ?, ?)`,
    id, nextNo, str(version.id), str(version.tool_policy_id), str(version.model_route_id),
    json(mcpIds), json(skillIds), json(pluginIds), json(appSnapshot), json(botSnapshot),
    contentHash, input.notes ?? "", input.created_by, createdAt,
  );
  audit({
    actorType: "console",
    actorId: input.created_by,
    action: "release.create",
    resourceType: "config_release",
    resourceId: id,
    detail: { release_no: nextNo, agent_version_id: version.id, content_hash: contentHash },
  });
  return getReleaseDetail(id);
}

function findPreviousActiveRelease(currentActiveId: string | null): Row | undefined {
  if (!currentActiveId) return undefined;
  return get<Row>(
    "SELECT * FROM config_releases WHERE id != ? AND status IN ('ARCHIVED','CANDIDATE','CANARY','ACTIVE') ORDER BY release_no DESC LIMIT 1",
    currentActiveId,
  );
}

export function setCanary(releaseId: string, percent: number, actorId: string): Row {
  if (!Number.isFinite(percent) || percent < 1 || percent > 100) throw apiError(422, "INVALID_PERCENT", "灰度比例必须在 1-100 之间");
  const release = get<Row>("SELECT * FROM config_releases WHERE id = ?", releaseId);
  if (!release) throw apiError(404, "RELEASE_NOT_FOUND", "配置发布不存在");
  const state = get<Row>("SELECT * FROM deployment_state WHERE id = 1");
  if (state?.active_release_id === releaseId) throw apiError(409, "ALREADY_ACTIVE", "该发布已经是 active release");
  run("UPDATE config_releases SET status = 'CANARY', rollout_percent = ? WHERE id = ?", percent, releaseId);
  run("UPDATE deployment_state SET canary_release_id = ?, canary_percent = ?, updated_at = ? WHERE id = 1", releaseId, percent, now());
  audit({
    actorType: "console",
    actorId,
    action: "release.canary",
    resourceType: "config_release",
    resourceId: releaseId,
    detail: { percent },
  });
  enqueueOutbox({
    topic: "platform.config.changed",
    eventType: "config.canary",
    key: releaseId,
    payload: { release_id: releaseId, percent },
  });
  emitRuntimeChanged();
  return getReleaseDetail(releaseId);
}

export function activateRelease(releaseId: string, actorId: string): Row {
  const release = get<Row>("SELECT * FROM config_releases WHERE id = ?", releaseId);
  if (!release) throw apiError(404, "RELEASE_NOT_FOUND", "配置发布不存在");
  const state = get<Row>("SELECT * FROM deployment_state WHERE id = 1");
  const previous = state?.active_release_id ? str(state.active_release_id) : null;
  // 重新校验 release 关联的 Agent 版本
  const agentVersion = get<Row>("SELECT * FROM agent_versions WHERE id = ?", str(release.agent_version_id));
  const checks = agentVersion ? validateAgentVersion(str(agentVersion.agent_id), str(agentVersion.id)) : { ok: false, checks: [] };
  if (!checks.ok) throw apiError(409, "RELEASE_VALIDATION_FAILED", "发布前校验失败", { checks: checks.checks });
  transaction(() => {
    if (previous && previous !== releaseId) {
      run("UPDATE config_releases SET status = 'ARCHIVED' WHERE id = ? AND status != 'ACTIVE'", previous);
    }
    run("UPDATE config_releases SET status = 'ACTIVE', rollout_percent = 100, activated_at = ? WHERE id = ?", now(), releaseId);
    run("UPDATE deployment_state SET active_release_id = ?, canary_release_id = NULL, canary_percent = 0, updated_at = ? WHERE id = 1", releaseId, now());
    const version = get<Row>("SELECT agent_id FROM agent_versions WHERE id = ?", str(release.agent_version_id));
    if (version) run("UPDATE agents SET active_version_id = ?, updated_at = ? WHERE id = ?", str(release.agent_version_id), now(), str(version.agent_id));
  });
  audit({
    actorType: "console",
    actorId,
    action: "release.activate",
    resourceType: "config_release",
    resourceId: releaseId,
    detail: { previous_release_id: previous, release_no: release.release_no },
  });
  enqueueOutbox({
    topic: "platform.config.changed",
    eventType: "config.activated",
    key: releaseId,
    payload: { release_id: releaseId, previous_release_id: previous },
  });
  emitRuntimeChanged();
  return getReleaseDetail(releaseId);
}

export function rollbackRelease(releaseId: string | undefined, actorId: string): Row {
  const state = get<Row>("SELECT * FROM deployment_state WHERE id = 1");
  const current = state?.active_release_id ? str(state.active_release_id) : null;
  let targetId = releaseId;
  if (!targetId) {
    const previous = findPreviousActiveRelease(current);
    targetId = previous ? str(previous.id) : undefined;
  }
  if (!targetId) throw apiError(409, "NO_ROLLBACK_TARGET", "没有可回滚的历史版本");
  const target = get<Row>("SELECT * FROM config_releases WHERE id = ?", targetId);
  if (!target) throw apiError(404, "RELEASE_NOT_FOUND", "回滚目标不存在");
  if (target.id === current) throw apiError(409, "ALREADY_ACTIVE", "目标版本已经是 active release");
  transaction(() => {
    if (current) run("UPDATE config_releases SET status = 'ARCHIVED', rolled_back_at = ? WHERE id = ?", now(), current);
    run("UPDATE config_releases SET status = 'ACTIVE', rollout_percent = 100, activated_at = ? WHERE id = ?", now(), targetId);
    run("UPDATE deployment_state SET active_release_id = ?, canary_release_id = NULL, canary_percent = 0, updated_at = ? WHERE id = 1", targetId, now());
    const version = get<Row>("SELECT agent_id FROM agent_versions WHERE id = ?", str(target.agent_version_id));
    if (version) run("UPDATE agents SET active_version_id = ?, updated_at = ? WHERE id = ?", str(target.agent_version_id), now(), str(version.agent_id));
  });
  audit({
    actorType: "console",
    actorId,
    action: "release.rollback",
    resourceType: "config_release",
    resourceId: targetId,
    detail: { previous_release_id: current, target_release_id: targetId },
  });
  enqueueOutbox({
    topic: "platform.config.changed",
    eventType: "config.rolled_back",
    key: targetId,
    payload: { release_id: targetId, rolled_back_from: current },
  });
  emitRuntimeChanged();
  return getReleaseDetail(targetId);
}

export function rolePermissions(role: string): string[] {
  if (role in ROLE_PERMISSIONS) return [...ROLE_PERMISSIONS[role as Role]];
  return [];
}

export function releaseRuntimeConfig(releaseId: string) {
  return loadReleaseConfig(releaseId);
}

export function auditUserAction(actorId: string, action: string, resourceType: string, resourceId: string, detail?: unknown): void {
  audit({ actorType: "console", actorId, action, resourceType, resourceId, traceId: "", detail });
  emitSse("config", "audit.changed", { action, resourceType, resourceId });
}
