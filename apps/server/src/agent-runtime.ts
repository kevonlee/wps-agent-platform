import { createHash, randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, AgentTool, BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import type { Model, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@wps-agent/contracts";
import { env } from "./env.js";
import { all, get, json, newId, now, parseJson, run, transaction } from "./db.js";
import type { RunRow, AgentVersionRow } from "./types.js";
import {
  executeWpsTool,
  getToolDef,
  parameterHash,
  sha256,
  type ToolArgs,
  type ToolExecutionResult,
} from "./catalog.js";
import { audit } from "./audit.js";
import { checkRateLimit, acquireLock, releaseLock, redis } from "./redis.js";
import { emitRuntimeChanged, emitSse, enqueueOutbox, kickOutbox, registerOutboxHandler } from "./events.js";
import { apiError } from "./http.js";
import { createStreamFn, resolveModel } from "./model.js";
import { putObject } from "./storage.js";
import {
  getAppRow,
  getPrimaryApp,
  resolveBotForApp,
  resolveBotRefForConversation,
} from "./app-service.js";
import { buildMessageUserText, resolveMessageAttachments, type MessageAttachment } from "./attachments.js";
import {
  applyWpsDisplayName,
  lookupCachedWpsDisplayName,
  scheduleWpsDisplayNameResolution,
} from "./wps-directory.js";
import { executeSkillRun } from "./skill-runner.js";
import {
  releaseSkillFromRow,
  skillRunToolDefinition,
  SKILL_RUN_TOOL_NAME,
  type ReleaseSkill,
} from "./skills.js";

interface ReleaseConfig {
  releaseId: string;
  releaseNo: number;
  agentVersion: AgentVersionRow;
  modelRoute: Record<string, unknown>;
  toolPolicy: {
    id: string;
    allowlist: string[];
    denylist: string[];
    approvalRules: Record<string, unknown>;
    limits: Record<string, unknown>;
  };
  skills: ReleaseSkill[];
  plugins: Array<{ id: string; name: string; version: string; trust_level: string }>;
  mcpServers: Array<{ id: string; name: string; status: string; tools_snapshot: unknown; domains: string[] }>;
}

interface PendingState {
  messages: AgentMessage[];
  toolCallId: string;
  toolName: string;
  args: ToolArgs;
  stepId: string;
  toolExecutionId: string;
  kind?: "approval" | "input";
}

const ASK_USER_TOOL_NAME = "ask_user";
const ASK_USER_TOOL_DEFINITION: ToolDefinition = {
  name: ASK_USER_TOOL_NAME,
  label: "询问用户",
  description: "当缺少必要信息、需要用户选择方案或确认格式时，向用户提出一个清晰的问题并暂停，等待用户回复后继续执行。",
  domain: "interaction",
  risk: "read",
  identity: "app",
  parameters: {
    type: "object",
    properties: {
      question: { type: "string", description: "要询问用户的问题，简洁明确" },
      options: { type: "array", items: { type: "string" }, description: "可选：给用户的候选选项" },
    },
    required: ["question"],
    additionalProperties: false,
  },
};

interface ActiveRunHandle {
  abort: () => void;
  pausedForApproval?: boolean;
}

interface AgentBundle {
  agent: Agent;
  state: { finalText: string; pendingEvents: Array<Promise<void>> };
  flag: { paused: boolean };
}

const activeRuns = new Map<string, ActiveRunHandle>();
const workerId = `worker-${process.pid}-${randomUUID().slice(0, 8)}`;

type Row = Record<string, unknown>;

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArgs(value: unknown): ToolArgs {
  return asObject(value);
}

function parseStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === "string");
  if (typeof value === "string") {
    const parsed = parseJson<unknown>(value, []);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  }
  return [];
}

function parsePendingState(value: unknown): PendingState | null {
  if (!value) return null;
  const parsed = typeof value === "string" ? parseJson<unknown>(value, null) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const data = parsed as Record<string, unknown>;
  if (!Array.isArray(data.messages) || typeof data.toolCallId !== "string" || typeof data.toolName !== "string") return null;
  return {
    messages: data.messages as AgentMessage[],
    toolCallId: data.toolCallId,
    toolName: data.toolName,
    args: asArgs(data.args),
    stepId: asString(data.stepId),
    toolExecutionId: asString(data.toolExecutionId),
    kind: data.kind === "input" ? "input" : "approval",
  };
}

function parseApprovalCommand(text: string): { decision: "approve" | "reject"; approvalId?: string; reason?: string } | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/^(批准|同意|确认|approve|reject|拒绝|驳回|no)(?:\s+(\S+))?(?:\s+([\s\S]+))?$/i);
  if (!match) return null;
  const keyword = match[1].toLowerCase();
  const decision = ["批准", "同意", "确认", "approve"].includes(keyword) ? "approve" : "reject";
  const second = match[2] ?? "";
  const tail = (match[3] ?? "").trim();
  const approvalId = /^appr_[A-Za-z0-9_-]+$/.test(second) ? second : undefined;
  const reason = approvalId ? tail : [second, tail].filter(Boolean).join(" ").trim();
  return { decision, ...(approvalId ? { approvalId } : {}), ...(reason ? { reason } : {}) };
}

function formatApprovalPrompt(input: {
  approvalId: string;
  toolName: string;
  toolLabel?: string;
  args: ToolArgs;
}): string {
  const argLines = Object.entries(input.args).map(([key, value]) => {
    const rendered = typeof value === "string" ? value : JSON.stringify(value);
    return `- ${key}: ${(rendered ?? "").slice(0, 500)}`;
  });
  return [
    "请确认是否执行以下操作：",
    `操作：${input.toolLabel || input.toolName}（${input.toolName}）`,
    "参数：",
    argLines.length ? argLines.join("\n") : "- 无",
    `审批编号：${input.approvalId}`,
    "回复「批准」继续，或回复「拒绝」取消（可附原因，例如：拒绝 参数不对）。",
    `审批 ${Math.max(1, Math.round(env.run.approvalTtlMs / 60_000))} 分钟内有效。`,
  ].join("\n");
}

function formatAskUserPrompt(question: string, options: string[]): string {
  const lines = [question];
  if (options.length) lines.push(`可选：${options.join(" / ")}`);
  lines.push("请直接回复您的选择或补充说明。");
  return lines.join("\n");
}

function buildAttachmentIntentPrompt(attachments: MessageAttachment[]): string {
  const names = attachments
    .map((item) => item.name || item.link_url || item.cloud_file_id || item.id)
    .filter(Boolean);
  const received = names.length > 1
    ? `已收到 ${names.length} 个文件：${names.join("、")}`
    : `已收到文件：${names[0] ?? "未命名文件"}`;
  return [
    received,
    "请问您希望我如何处理这个文件？",
    "例如：总结内容、提取关键信息、核对或整理格式、翻译、转换为其他格式。",
    "请直接回复您的具体需求，我会继续处理。",
  ].join("\n");
}

export async function addRunEvent(runId: string, type: string, payload: unknown): Promise<void> {
  const createdAt = now();
  const row = await get<{ seq: number }>(
    `INSERT INTO run_events (id, run_id, seq, type, payload, created_at)
     SELECT ?, ?, COALESCE(MAX(seq), 0) + 1, ?, ?, ? FROM run_events WHERE run_id = ?
     RETURNING seq`,
    newId("evt"), runId, type, json(payload), createdAt, runId,
  );
  emitSse(`run:${runId}`, type, { seq: row?.seq ?? 0, payload, created_at: createdAt });
}

function updateRunFields(runId: string, fields: Record<string, string | number | null>): Promise<void> {
  const keys = Object.keys(fields).filter((key) => /^[a-z_]+$/.test(key));
  if (!keys.length) return Promise.resolve();
  const clauses = keys.map((key) => `${key} = ?`);
  const values = keys.map((key) => fields[key] ?? null);
  return run(`UPDATE runs SET ${clauses.join(", ")}, updated_at = ? WHERE id = ?`, ...values, now(), runId).then(() => undefined);
}

export async function selectReleaseForConversation(conversationKey: string, botRef?: string): Promise<string> {
  type DeploymentRow = { active_release_id: string | null; canary_release_id: string | null; canary_percent: number };
  let state = botRef
    ? await get<DeploymentRow>("SELECT active_release_id, canary_release_id, canary_percent FROM bot_deployment_state WHERE bot_ref = ?", botRef)
    : undefined;
  if (!state || (!state.active_release_id && !state.canary_release_id)) {
    state = await get<DeploymentRow>("SELECT active_release_id, canary_release_id, canary_percent FROM deployment_state WHERE id = 1");
  }
  if (!state) throw apiError(500, "DEPLOYMENT_NOT_INITIALIZED", "部署尚未初始化");
  if (state.canary_release_id && state.canary_percent > 0) {
    const bucket = createHash("sha1").update(conversationKey).digest()[0] % 100;
    if (bucket < state.canary_percent) return state.canary_release_id;
  }
  if (!state.active_release_id) {
    if (state.canary_release_id) return state.canary_release_id;
    throw apiError(500, "NO_ACTIVE_RELEASE", "没有激活的配置发布");
  }
  return state.active_release_id;
}

export async function loadReleaseConfig(releaseId: string): Promise<ReleaseConfig> {
  const release = await get<Row>("SELECT * FROM config_releases WHERE id = ?", releaseId);
  if (!release) throw apiError(404, "RELEASE_NOT_FOUND", "配置发布不存在");
  const agentVersion = await get<AgentVersionRow>("SELECT * FROM agent_versions WHERE id = ?", asString(release.agent_version_id));
  if (!agentVersion) throw apiError(500, "AGENT_VERSION_MISSING", "配置发布引用的 Agent 版本不存在");
  const policyRow = await get<Row>("SELECT * FROM tool_policies WHERE id = ?", asString(release.tool_policy_id));
  const routeRow = await get<Row>("SELECT * FROM model_routes WHERE id = ?", asString(release.model_route_id));
  const skillIds = parseStringArray(release.skill_ids);
  const pluginIds = parseStringArray(release.plugin_ids);
  const mcpIds = parseStringArray(release.mcp_ids);
  const skillRows = await Promise.all(skillIds.map((id) => get<Row>("SELECT id, name, version, description, manifest, checksum, source_ref, status, review_status FROM skill_packages WHERE id = ?", id)));
  const pluginRows = await Promise.all(pluginIds.map((id) => get<Row>("SELECT id, name, version, trust_level FROM pi_plugins WHERE id = ?", id)));
  const mcpRows = await Promise.all(mcpIds.map((id) => get<Row>("SELECT id, name, status, tools_snapshot, domains FROM mcp_servers WHERE id = ?", id)));
  const skills = skillRows
    .filter((row): row is Row => row !== undefined && asString(row.review_status) === "APPROVED" && asString(row.status) === "ENABLED")
    .map((row) => releaseSkillFromRow(row));
  const plugins = pluginRows
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({ id: asString(row.id), name: asString(row.name), version: asString(row.version), trust_level: asString(row.trust_level) }));
  const mcpServers = mcpRows
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({
      id: asString(row.id),
      name: asString(row.name),
      status: asString(row.status, "ENABLED"),
      tools_snapshot: parseJson<unknown>(row.tools_snapshot, []),
      domains: parseStringArray(row.domains),
    }));

  return {
    releaseId,
    releaseNo: Number(release.release_no ?? 0),
    agentVersion,
    modelRoute: routeRow ?? {},
    toolPolicy: {
      id: asString(policyRow?.id),
      allowlist: parseStringArray(policyRow?.allowlist),
      denylist: parseStringArray(policyRow?.denylist),
      approvalRules: parseJson<Record<string, unknown>>(policyRow?.approval_rules, {}),
      limits: parseJson<Record<string, unknown>>(policyRow?.limits, {}),
    },
    skills,
    plugins,
    mcpServers,
  };
}

function isToolDefinition(value: Record<string, unknown>): boolean {
  return typeof value.name === "string"
    && typeof value.label === "string"
    && typeof value.description === "string"
    && typeof value.domain === "string"
    && (value.risk === "read" || value.risk === "write" || value.risk === "high-risk")
    && (value.identity === "app" || value.identity === "delegated")
    && Boolean(value.parameters && typeof value.parameters === "object");
}

function allowedToolDefs(release: ReleaseConfig): ToolDefinition[] {
  const enabledMcpTools = new Map<string, ToolDefinition>();
  for (const server of release.mcpServers) {
    if (server.status !== "ENABLED") continue;
    const snapshot = server.tools_snapshot;
    const tools = Array.isArray(snapshot) ? snapshot : parseJson<unknown>(snapshot, []);
    if (!Array.isArray(tools)) continue;
    for (const tool of tools) {
      const obj = asObject(tool);
      if (typeof obj.name !== "string") continue;
      if (isToolDefinition(obj)) {
        enabledMcpTools.set(obj.name, obj as unknown as ToolDefinition);
      } else {
        const def = getToolDef(obj.name);
        if (def) enabledMcpTools.set(obj.name, def);
      }
    }
  }
  const allowlist = release.toolPolicy.allowlist;
  const allowAll = allowlist.length === 0;
  const allowed = new Set(allowlist);
  const denied = new Set(release.toolPolicy.denylist);
  const result: ToolDefinition[] = [];
  for (const [name, def] of enabledMcpTools) {
    if ((!allowAll && !allowed.has(name)) || denied.has(name)) continue;
    result.push(def);
  }
  const skillDef = skillRunToolDefinition(release.skills);
  if (skillDef && (allowAll || allowed.has(skillDef.name)) && !denied.has(skillDef.name)) {
    result.push(skillDef);
  }
  if (!denied.has(ASK_USER_TOOL_NAME)) {
    result.push(ASK_USER_TOOL_DEFINITION);
  }
  return result;
}

function buildSystemPrompt(release: ReleaseConfig): string {
  const interactionRule = [
    "【用户交互规则】",
    "当缺少必要信息、需要用户选择方案或确认格式/范围时，先调用 ask_user 工具提问并暂停，收到用户回复后继续执行；不要重复询问已经提供的信息。",
    "写操作由平台自动向用户请求确认；不要绕过审批或代替用户批准。",
  ].join("\n");
  const basePrompt = `${release.agentVersion.system_prompt}\n\n${interactionRule}`;
  if (!release.skills.length) return basePrompt;
  const sections: string[] = [];
  let budget = 40_000;
  for (const skill of release.skills) {
    if (budget <= 0) break;
    const lines: string[] = [`## Skill: ${skill.name} v${skill.version}`];
    if (skill.description) lines.push(skill.description);
    if (skill.manifest.instructions) lines.push(skill.manifest.instructions);
    if (skill.manifest.runtime === "python" && skill.manifest.scripts.length) {
      lines.push("可用 Python 脚本（通过 skill_run 工具执行；隔离容器执行，工作目录 /work 包含 Skill 文件临时副本且可写，/skill 为只读原目录）：");
      for (const script of skill.manifest.scripts) {
        const desc = skill.manifest.script_config[script]?.description;
        lines.push(`- ${script}${desc ? `：${desc}` : ""}`);
      }
      lines.push(`调用示例：skill_run({"skill": ${JSON.stringify(skill.name)}, "script": ${JSON.stringify(skill.manifest.scripts[0])}, "args": []})`);
    }
    const section = lines.join("\n");
    if (section.length > budget) {
      sections.push(`${section.slice(0, budget)}\n…（Skill 指令已截断）`);
      budget = 0;
    } else {
      sections.push(section);
      budget -= section.length;
    }
  }
  return `${basePrompt}\n\n已启用 Skill（管理员审核并随发布固定）：\n\n${sections.join("\n\n")}`;
}

async function getConversation(conversationId: string): Promise<Row> {
  const conversation = await get<Row>("SELECT * FROM conversations WHERE id = ?", conversationId);
  if (!conversation) throw apiError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
  return conversation;
}

async function getRun(runId: string): Promise<RunRow> {
  const row = await get<RunRow>("SELECT * FROM runs WHERE id = ?", runId);
  if (!row) throw apiError(404, "RUN_NOT_FOUND", "运行记录不存在");
  return row;
}

async function startStep(input: {
  runId: string;
  type: string;
  status: string;
  toolName?: string;
  toolCallId?: string;
  identityType?: string;
  inputHash?: string;
  inputSummary?: unknown;
}): Promise<string> {
  const id = newId("step");
  await run(
    `INSERT INTO run_steps (id, run_id, seq, type, status, tool_name, tool_call_id, identity_type, input_hash, input_summary, started_at)
     VALUES (?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM run_steps WHERE run_id = ?), ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, input.runId, input.runId, input.type, input.status,
    input.toolName ?? null, input.toolCallId ?? null, input.identityType ?? null,
    input.inputHash ?? null, input.inputSummary === undefined ? null : JSON.stringify(input.inputSummary).slice(0, 4000), now(),
  );
  return id;
}

async function finishStep(stepId: string, status: string, resultSummary: unknown, errorCode?: string): Promise<void> {
  await run(
    "UPDATE run_steps SET status = ?, result_summary = ?, error_code = ?, finished_at = ? WHERE id = ?",
    status,
    resultSummary === undefined ? null : JSON.stringify(resultSummary).slice(0, 4000),
    errorCode ?? null,
    now(),
    stepId,
  );
}

async function recordToolStart(input: {
  runId: string;
  toolName: string;
  toolCallId: string;
  args: ToolArgs;
  identityType: string;
  appId?: string;
  status?: string;
}): Promise<{ stepId: string; toolExecutionId: string; hash: string; existing: boolean }> {
  const hash = parameterHash(input.args);
  const existing = await get<Row>("SELECT * FROM tool_executions WHERE run_id = ? AND tool_call_id = ?", input.runId, input.toolCallId);
  if (existing) {
    return {
      stepId: asString(existing.step_id),
      toolExecutionId: asString(existing.id),
      hash,
      existing: true,
    };
  }
  const stepId = await startStep({
    runId: input.runId,
    type: "tool_call",
    status: input.status ?? "RUNNING",
    toolName: input.toolName,
    toolCallId: input.toolCallId,
    identityType: input.identityType,
    inputHash: hash,
    inputSummary: input.args,
  });
  const toolExecutionId = newId("tool");
  await run(
    `INSERT INTO tool_executions (id, run_id, step_id, tool_call_id, tool_name, identity_type, identity_id, parameter_hash, status, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    toolExecutionId, input.runId, stepId, input.toolCallId, input.toolName, input.identityType,
    input.identityType === "delegated" ? "user" : input.appId ?? env.appId,
    hash, input.status ?? "PENDING", now(),
  );
  return { stepId, toolExecutionId, hash, existing: false };
}

function resourceIdOf(result?: ToolExecutionResult): string | null {
  if (!result || !result.data || typeof result.data !== "object" || Array.isArray(result.data)) return null;
  if (!("id" in result.data)) return null;
  const value = result.data.id;
  return typeof value === "string" || typeof value === "number" ? String(value) : null;
}

async function updateToolExecution(toolExecutionId: string, status: string, result?: ToolExecutionResult): Promise<void> {
  await run(
    "UPDATE tool_executions SET status = ?, result_ref = ?, external_resource_id = ?, finished_at = ? WHERE id = ?",
    status,
    result ? JSON.stringify(result.data).slice(0, 4000) : null,
    resourceIdOf(result),
    now(),
    toolExecutionId,
  );
}

function toolResultMessage(toolCallId: string, toolName: string, result: ToolExecutionResult): ToolResultMessage {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: result.ok ? JSON.stringify(result.data) : JSON.stringify({ error: result.errorCode ?? "TOOL_ERROR", message: result.summary }) }],
    isError: !result.ok,
    timestamp: Date.now(),
  };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const item = block as Record<string, unknown>;
      return item.type === "text" && typeof item.text === "string" ? item.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

function isToolAllowed(def: ToolDefinition, allowed: ToolDefinition[]): boolean {
  return allowed.some((tool) => tool.name === def.name);
}

async function featureSwitch(key: string): Promise<boolean> {
  const row = await get<{ enabled: number }>("SELECT enabled FROM feature_switches WHERE key = ?", key);
  return row ? Number(row.enabled) === 1 : true;
}

function createAgentTools(input: {
  runId: string;
  userId: string | null;
  appId: string;
  release: ReleaseConfig;
  allowed: ToolDefinition[];
  traceId: string;
}): AgentTool[] {
  return input.allowed.map((def) => ({
    name: def.name,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    executionMode: def.risk === "read" ? "parallel" : "sequential",
    replay: def.risk === "read" ? "safe" : "never",
    execute: async (toolCallId: string, params: unknown) => {
      const args = asArgs(params);
      const record = await recordToolStart({
        runId: input.runId,
        toolName: def.name,
        toolCallId,
        args,
        identityType: def.identity,
        appId: input.appId,
        status: "EXECUTING",
      });
      await updateRunFields(input.runId, { checkpoint_step: Number((await get<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM run_steps WHERE run_id = ?", input.runId))?.max_seq ?? 0) });
      await updateToolExecution(record.toolExecutionId, "EXECUTING");
      await addRunEvent(input.runId, "tool_execution_start", { tool: def.name, tool_call_id: toolCallId, args });
      if (def.name === SKILL_RUN_TOOL_NAME) {
        const conversationId = await getConversationIdForRun(input.runId);
        if (conversationId) {
          const skillLabel = asString(args.skill) || "Skill";
          const scriptLabel = asString(args.script);
          await enqueueAssistantMessage(
            input.runId,
            conversationId,
            `正在执行 Skill：${skillLabel}${scriptLabel ? ` / ${scriptLabel}` : ""}，请稍候。`,
          );
        }
      }
      const result = def.name === ASK_USER_TOOL_NAME
        ? { ok: false, data: null, summary: "ask_user 必须通过运行暂停流程向用户提问", errorCode: "ASK_USER_REQUIRED" }
        : def.name === SKILL_RUN_TOOL_NAME
        ? await executeSkillRun(args, input.release.skills, {
            runId: input.runId,
            userId: input.userId,
            appId: input.appId,
          })
        : await executeWpsTool(def.name, args, {
            runId: input.runId,
            userId: input.userId,
            identity: def.identity,
            appId: input.appId,
            traceId: input.traceId,
          });
      await updateToolExecution(record.toolExecutionId, result.ok ? "SUCCEEDED" : "FAILED", result);
      await finishStep(record.stepId, result.ok ? "SUCCEEDED" : "FAILED", result.data, result.errorCode);
      await addRunEvent(input.runId, "tool_execution_end", {
        tool: def.name,
        tool_call_id: toolCallId,
        status: result.ok ? "SUCCEEDED" : "FAILED",
        summary: result.summary,
        data: result.data,
      });
      await audit({
        actorType: "system",
        actorId: "agent-worker",
        action: "tool.call",
        resourceType: "run",
        resourceId: input.runId,
        traceId: input.traceId,
        detail: { tool: def.name, tool_call_id: toolCallId, risk: def.risk, identity: def.identity, status: result.ok ? "SUCCEEDED" : "FAILED" },
      });
      return {
        content: [{ type: "text", text: result.ok ? JSON.stringify(result.data) : JSON.stringify({ error: result.errorCode ?? "TOOL_ERROR", message: result.summary }) }],
        details: result.data,
        isError: !result.ok,
      };
    },
  }));
}

function createAgent(input: {
  runId: string;
  userId: string | null;
  appId: string;
  release: ReleaseConfig;
  traceId: string;
  initialMessages?: AgentMessage[];
}): AgentBundle {
  const model: Model<"openai-completions"> = resolveModel(input.release.modelRoute);
  const allowed = allowedToolDefs(input.release);
  const tools = createAgentTools({ runId: input.runId, userId: input.userId, appId: input.appId, release: input.release, allowed, traceId: input.traceId });
  const state: { finalText: string; pendingEvents: Array<Promise<void>> } = { finalText: "", pendingEvents: [] };
  const flag: { paused: boolean } = { paused: false };

  const agent = new Agent({
    initialState: {
      systemPrompt: buildSystemPrompt(input.release),
      model,
      tools,
      ...(input.initialMessages ? { messages: input.initialMessages } : {}),
    },
    streamFn: createStreamFn(input.release.modelRoute),
    beforeToolCall: async (context: BeforeToolCallContext) => {
      const def = allowed.find((tool) => tool.name === context.toolCall.name) ?? getToolDef(context.toolCall.name);
      if (!def || !isToolAllowed(def, allowed)) {
        await addRunEvent(input.runId, "policy_denied", { tool: context.toolCall.name, reason: "TOOL_NOT_ALLOWED" });
        return { block: true, reason: "当前 Agent 工具策略未允许该工具", terminate: true };
      }
      if ((def.risk === "write" || def.risk === "high-risk") && !(await featureSwitch("write_tools_enabled"))) {
        await addRunEvent(input.runId, "policy_denied", { tool: def.name, reason: "WRITE_TOOLS_DISABLED" });
        return { block: true, reason: "写工具已被运营人员暂停", terminate: true };
      }
      if (def.name === ASK_USER_TOOL_NAME) {
        const args = asArgs(context.args);
        const question = asString(args.question).trim();
        if (!question) {
          await addRunEvent(input.runId, "policy_denied", { tool: def.name, reason: "QUESTION_REQUIRED" });
          return { block: true, reason: "ask_user 缺少 question 参数", terminate: true };
        }
        const rawOptions = Array.isArray(args.options) ? args.options : [];
        const options = rawOptions.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim()).slice(0, 10);
        const record = await recordToolStart({
          runId: input.runId,
          toolName: def.name,
          toolCallId: context.toolCall.id,
          args: { question, ...(options.length ? { options } : {}) },
          identityType: def.identity,
          appId: input.appId,
          status: "WAITING_INPUT",
        });
        const pending: PendingState = {
          messages: context.context.messages,
          toolCallId: context.toolCall.id,
          toolName: def.name,
          args: { question, ...(options.length ? { options } : {}) },
          stepId: record.stepId,
          toolExecutionId: record.toolExecutionId,
          kind: "input",
        };
        await updateRunFields(input.runId, { status: "WAITING_INPUT", pending_state: json(pending), lease_owner: null, lease_expires_at: null });
        flag.paused = true;
        await addRunEvent(input.runId, "input_requested", {
          question,
          options,
          tool_call_id: context.toolCall.id,
        });
        await enqueueAssistantMessage(input.runId, await getConversationIdForRun(input.runId), formatAskUserPrompt(question, options));
        await audit({
          actorType: "system",
          actorId: "agent-worker",
          action: "input.request",
          resourceType: "run",
          resourceId: input.runId,
          traceId: input.traceId,
          detail: { tool_call_id: context.toolCall.id, question: question.slice(0, 300) },
        });
        return { block: true, reason: "USER_INPUT_REQUIRED", terminate: true };
      }
      if (def.risk === "write" || def.risk === "high-risk") {
        const args = asArgs(context.args);
        const record = await recordToolStart({
          runId: input.runId,
          toolName: def.name,
          toolCallId: context.toolCall.id,
          args,
          identityType: def.identity,
          appId: input.appId,
          status: "WAITING_APPROVAL",
        });
        const approvalId = newId("appr");
        const parameterSummary = json(args).slice(0, 4000);
        const pending: PendingState = {
          messages: context.context.messages,
          toolCallId: context.toolCall.id,
          toolName: def.name,
          args,
          stepId: record.stepId,
          toolExecutionId: record.toolExecutionId,
          kind: "approval",
        };
        await run(
          `INSERT INTO approvals
            (id, run_id, step_id, tool_execution_id, status, risk_level, tool_name, parameter_summary, parameter_hash, requested_by, expires_at, created_at, pending_state)
           VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)`,
          approvalId, input.runId, record.stepId, record.toolExecutionId, def.risk, def.name,
         parameterSummary, record.hash, input.userId ?? "u_unknown",
         new Date(Date.now() + env.run.approvalTtlMs).toISOString(), now(), json(pending),
        );
        await updateRunFields(input.runId, { status: "WAITING_APPROVAL", pending_state: json(pending), lease_owner: null, lease_expires_at: null });
        flag.paused = true;
        await addRunEvent(input.runId, "approval_requested", {
          approval_id: approvalId,
          tool: def.name,
          risk: def.risk,
          args,
          parameter_hash: record.hash,
        });
        await enqueueOutbox({
          topic: "wps.outbound.commands",
          eventType: "outbound.approval_card",
          key: input.runId,
          payload: {
            command_id: newId("cmd"),
            run_id: input.runId,
            conversation_id: await getConversationIdForRun(input.runId),
            kind: "approval_card",
            content: formatApprovalPrompt({
              approvalId,
              toolName: def.name,
              toolLabel: def.label,
              args,
            }),
          },
        });
        await audit({
          actorType: "system",
          actorId: "agent-worker",
          action: "approval.request",
          resourceType: "approval",
          resourceId: approvalId,
          traceId: input.traceId,
          detail: { run_id: input.runId, tool: def.name, parameter_hash: record.hash },
        });
        return { block: true, reason: "APPROVAL_REQUIRED", terminate: true };
      }
      return undefined;
    },
    finishTurn: async () => (flag.paused ? { action: "end" } : undefined),
  });

  agent.subscribe((event: AgentEvent) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      const text = contentToText(event.message.content);
      if (text) {
        state.finalText = text;
        state.pendingEvents.push(addRunEvent(input.runId, "assistant_message", { text }));
      }
    }
  });

  activeRuns.set(input.runId, { abort: () => agent.abort(), pausedForApproval: flag.paused });
  return { agent, state, flag };
}

async function getConversationIdForRun(runId: string): Promise<string> {
  const row = await get<{ conversation_id: string }>("SELECT conversation_id FROM runs WHERE id = ?", runId);
  return asString(row?.conversation_id);
}

async function getLastInboundMessage(conversationId: string): Promise<Row | undefined> {
  return get<Row>(
    "SELECT * FROM messages WHERE conversation_id = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1",
    conversationId,
  );
}

const HISTORY_MAX_MESSAGES = 24;
const HISTORY_MAX_TOTAL_CHARS = 12_000;
const HISTORY_MAX_MESSAGE_CHARS = 3_000;
const TRANSIENT_HISTORY_PREFIXES = [
  "已收到，正在处理，请稍候。",
  "请确认是否执行以下操作：",
  "有新的写操作待审批：",
  "正在执行 Skill：",
];

function isTransientHistoryMessage(content: string): boolean {
  const text = content.trim();
  return !text || TRANSIENT_HISTORY_PREFIXES.some((prefix) => text.startsWith(prefix));
}

function historyText(content: string): string {
  if (content.length <= HISTORY_MAX_MESSAGE_CHARS) return content;
  return `${content.slice(0, HISTORY_MAX_MESSAGE_CHARS)}\n……（历史内容已截断）`;
}

function emptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

async function loadConversationHistory(
  conversationId: string,
  currentMessage: Row,
  model: Model<"openai-completions">,
): Promise<AgentMessage[]> {
  const currentTime = asString(currentMessage.created_at);
  const rows = await all<Row>(
    `SELECT id, direction, content, created_at
     FROM messages
     WHERE conversation_id = ? AND id <> ?
     ORDER BY created_at DESC
     LIMIT 80`,
    conversationId,
    asString(currentMessage.id),
  );
  const entries: Array<{ role: "user" | "assistant"; content: string; timestamp: number }> = [];
  for (const row of [...rows].reverse()) {
    const createdAt = asString(row.created_at);
    if (currentTime && createdAt && createdAt > currentTime) continue;
    const content = asString(row.content);
    if (isTransientHistoryMessage(content)) continue;
    const role: "user" | "assistant" = asString(row.direction) === "inbound" ? "user" : "assistant";
    const text = historyText(content);
    const timestamp = Number.isFinite(Date.parse(createdAt)) ? Date.parse(createdAt) : Date.now();
    const previous = entries[entries.length - 1];
    if (previous && previous.role === role) {
      previous.content = `${previous.content}\n\n${text}`;
      previous.timestamp = timestamp;
    } else {
      entries.push({ role, content: text, timestamp });
    }
  }
  const selected = entries.slice(-HISTORY_MAX_MESSAGES);
  const capped: typeof entries = [];
  let totalChars = 0;
  for (let index = selected.length - 1; index >= 0; index -= 1) {
    const entry = selected[index];
    if (capped.length > 0 && totalChars + entry.content.length > HISTORY_MAX_TOTAL_CHARS) break;
    capped.unshift(entry);
    totalChars += entry.content.length;
  }
  while (capped.length > 0 && capped[0].role === "assistant") capped.shift();
  return capped.map((entry): AgentMessage => {
    if (entry.role === "user") {
      return { role: "user", content: entry.content, timestamp: entry.timestamp };
    }
    return {
      role: "assistant",
      content: [{ type: "text", text: entry.content }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: emptyUsage(),
      stopReason: "stop",
      timestamp: entry.timestamp,
    };
  });
}

async function enqueueAssistantMessage(runId: string, conversationId: string, text: string): Promise<void> {
  const conv = await getConversation(conversationId);
  await enqueueOutbox({
    topic: "wps.outbound.commands",
    eventType: "outbound.message",
    key: conversationId,
    payload: {
      command_id: newId("cmd"),
      run_id: runId,
      conversation_id: conversationId,
      app_id: asString(conv.app_id),
      bot_id: asString(conv.bot_id),
      kind: "message",
      content: text,
    },
  });
}

async function finalizeSuccess(runId: string, conversationId: string, text: string): Promise<void> {
  await updateRunFields(runId, {
    status: "SUCCEEDED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: null,
    error_message: null,
    pending_state: null,
  });
  const finalText = text || "任务已完成。";
  await addRunEvent(runId, "state", { status: "SUCCEEDED", message: "运行完成" });
  await enqueueAssistantMessage(runId, conversationId, finalText);
  const runRow = await getRun(runId);
  await audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.complete",
    resourceType: "run",
    resourceId: runId,
    traceId: runRow.trace_id,
    detail: { status: "SUCCEEDED" },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  await drainPendingInputs(conversationId);
}

async function finalizeFailure(runId: string, conversationId: string, code: string, message: string): Promise<void> {
  await updateRunFields(runId, {
    status: "FAILED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: code,
    error_message: message,
    pending_state: null,
  });
  await addRunEvent(runId, "state", { status: "FAILED", message });
  await enqueueAssistantMessage(runId, conversationId, `处理失败：${message}`);
  const runRow = await getRun(runId);
  await audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.failed",
    resourceType: "run",
    resourceId: runId,
    traceId: runRow.trace_id,
    detail: { error_code: code, message },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  await drainPendingInputs(conversationId);
}

async function cancelFinalize(runId: string, conversationId: string): Promise<void> {
  await updateRunFields(runId, {
    status: "CANCELLED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: "CANCELLED",
    error_message: "用户取消",
    pending_state: null,
  });
  await addRunEvent(runId, "state", { status: "CANCELLED", message: "用户取消运行" });
  const runRow = await getRun(runId);
  await audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.cancelled",
    resourceType: "run",
    resourceId: runId,
    traceId: runRow.trace_id,
    detail: { reason: "cancelled" },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  await drainPendingInputs(conversationId);
}

function isFinalStatus(status: string): boolean {
  return ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(status);
}

function startRunLeaseHeartbeat(runId: string, lockKey: string): NodeJS.Timeout {
  const leaseMs = env.run.leaseMs;
  const timer = setInterval(() => {
    void redis.expire(lockKey, Math.max(1, Math.ceil(leaseMs / 1000))).catch(() => undefined);
    void updateRunFields(runId, { lease_expires_at: new Date(Date.now() + leaseMs).toISOString() }).catch(() => undefined);
  }, Math.max(1_000, Math.floor(leaseMs / 3)));
  timer.unref?.();
  return timer;
}

interface StaleRunReason {
  code: string;
  message: string;
}

function staleRunReason(runRow: Row | RunRow, nowMs = Date.now()): StaleRunReason | null {
  const status = asString(runRow.status);
  if (isFinalStatus(status)) return null;
  const updatedAt = Date.parse(asString(runRow.updated_at));
  if (status === "WAITING_INPUT") {
    if (Number.isFinite(updatedAt) && nowMs - updatedAt >= env.run.waitingInputTtlMs) {
      return { code: "INPUT_TIMEOUT", message: "等待用户回复超时，任务已结束" };
    }
    return null;
  }
  if (status === "QUEUED") {
    if (Number.isFinite(updatedAt) && nowMs - updatedAt >= env.run.queueTimeoutMs) {
      return { code: "QUEUE_TIMEOUT", message: "排队超时，任务已结束" };
    }
    return null;
  }
  if (status === "RUNNING") {
    const runId = asString(runRow.id);
    if (activeRuns.has(runId)) return null;
    const leaseExpiresAt = Date.parse(asString(runRow.lease_expires_at));
    if (Number.isFinite(leaseExpiresAt)) {
      if (leaseExpiresAt <= nowMs) {
        return { code: "RUN_LEASE_EXPIRED", message: "运行超时或服务中断，任务已结束" };
      }
      return null;
    }
    if (Number.isFinite(updatedAt) && nowMs - updatedAt >= Math.max(env.run.leaseMs * 2, 60_000)) {
      return { code: "RUN_TIMEOUT", message: "运行超时或服务中断，任务已结束" };
    }
  }
  return null;
}

async function finalizeTimedOutRun(runRow: Row | RunRow, code: string, message: string): Promise<boolean> {
  const runId = asString(runRow.id);
  const previousStatus = asString(runRow.status);
  const finishedAt = now();
  const result = await run(
    `UPDATE runs
     SET status = 'TIMED_OUT', finished_at = ?, lease_owner = NULL, lease_expires_at = NULL,
         error_code = ?, error_message = ?, pending_state = NULL, updated_at = ?
     WHERE id = ? AND status = ?`,
    finishedAt, code, message, finishedAt, runId, previousStatus,
  );
  if (Number(result.changes) === 0) return false;
  const pending = parsePendingState(runRow.pending_state);
  if (pending) {
    await updateToolExecution(pending.toolExecutionId, "FAILED");
    await finishStep(pending.stepId, "CANCELLED", { error: code }, code);
  }
  await run(
    "UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE run_id = ? AND status = 'PENDING'",
    finishedAt, message, runId,
  );
  await run("UPDATE run_inputs SET status = 'CANCELLED', consumed_at = ? WHERE run_id = ? AND status = 'PENDING'", finishedAt, runId);
  await run(
    "UPDATE tool_executions SET status = 'FAILED', finished_at = ? WHERE run_id = ? AND status IN ('PENDING','WAITING_APPROVAL','WAITING_INPUT','EXECUTING','RUNNING')",
    finishedAt, runId,
  );
  await run(
    "UPDATE run_steps SET status = 'CANCELLED', error_code = ?, finished_at = ? WHERE run_id = ? AND status IN ('RUNNING','WAITING_APPROVAL','WAITING_INPUT','PENDING')",
    code, finishedAt, runId,
  );
  await addRunEvent(runId, "state", { status: "TIMED_OUT", message });
  await audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.timeout",
    resourceType: "run",
    resourceId: runId,
    traceId: asString(runRow.trace_id),
    detail: { previous_status: previousStatus, error_code: code },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  return true;
}

async function expireStaleActiveRun(runRow: Row | RunRow): Promise<boolean> {
  const runId = asString(runRow.id);
  if (asString(runRow.status) === "WAITING_APPROVAL") {
    const pendingApproval = await get<Row>(
      "SELECT * FROM approvals WHERE run_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1",
      runId,
    );
    if (pendingApproval) {
      if (asString(pendingApproval.expires_at) > now()) return false;
      const expired = await run(
        "UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE id = ? AND status = 'PENDING'",
        now(), "审批超时", asString(pendingApproval.id),
      );
      if (Number(expired.changes) === 0) return false;
      await finalizeTimedOutRun(runRow, "APPROVAL_EXPIRED", "审批超时");
      return true;
    }
    const updatedAt = Date.parse(asString(runRow.updated_at));
    if (Number.isFinite(updatedAt) && Date.now() - updatedAt >= env.run.approvalTtlMs) {
      return finalizeTimedOutRun(runRow, "APPROVAL_MISSING", "审批状态缺失，任务已结束");
    }
    return false;
  }
  const reason = staleRunReason(runRow);
  if (!reason) return false;
  return finalizeTimedOutRun(runRow, reason.code, reason.message);
}

export async function reapStaleRuns(): Promise<{ expired: number }> {
  await expireApprovals();
  let expired = 0;
  const nowMs = Date.now();
  const waitingCutoff = new Date(nowMs - env.run.waitingInputTtlMs).toISOString();
  const queueCutoff = new Date(nowMs - env.run.queueTimeoutMs).toISOString();
  const leaseFallbackCutoff = new Date(nowMs - Math.max(env.run.leaseMs * 2, 60_000)).toISOString();
  const approvalCutoff = new Date(nowMs - env.run.approvalTtlMs).toISOString();
  const candidates = await all<Row>(
    `SELECT * FROM runs
     WHERE (status = 'WAITING_INPUT' AND updated_at <= ?)
        OR (status = 'QUEUED' AND updated_at <= ?)
        OR (status = 'RUNNING' AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ?)
            OR (lease_expires_at IS NULL AND updated_at <= ?)))
        OR (status = 'WAITING_APPROVAL' AND updated_at <= ?)
     ORDER BY created_at ASC
     LIMIT 200`,
    waitingCutoff, queueCutoff, new Date(nowMs).toISOString(), leaseFallbackCutoff, approvalCutoff,
  );
  for (const runRow of candidates) {
    try {
      if (await expireStaleActiveRun(runRow)) expired += 1;
    } catch (error) {
      if (env.nodeEnv !== "test") console.error("[runtime] reap stale run failed", asString(runRow.id), error instanceof Error ? error.message : error);
    }
  }
  const orphanApprovals = await all<Row>(
    `SELECT a.id, a.run_id FROM approvals a JOIN runs r ON r.id = a.run_id
     WHERE a.status = 'PENDING' AND r.status IN ('SUCCEEDED','FAILED','CANCELLED','TIMED_OUT')
     ORDER BY a.created_at ASC LIMIT 200`,
  );
  for (const approval of orphanApprovals) {
    await run(
      "UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE id = ? AND status = 'PENDING'",
      now(), "运行已结束", asString(approval.id),
    );
  }
  await run(
    "DELETE FROM conversation_pending_inputs WHERE created_at <= ?",
    new Date(nowMs - env.run.waitingInputTtlMs).toISOString(),
  );
  if (expired > 0) emitRuntimeChanged();
  return { expired };
}

async function executeRun(runId: string): Promise<void> {
  if (activeRuns.has(runId)) return;
  const runRow = await getRun(runId);
  if (runRow.status !== "QUEUED") return;
  const lockKey = `wps-agent:run:${runId}`;
  const acquired = await acquireLock(lockKey, workerId, env.run.leaseMs);
  if (!acquired) return;
  let leaseTimer: NodeJS.Timeout | undefined;
  try {
    const conversation = await getConversation(runRow.conversation_id);
    const lastMessage = await getLastInboundMessage(runRow.conversation_id);
    if (!lastMessage) {
      await finalizeFailure(runId, runRow.conversation_id, "NO_INPUT", "没有找到用户消息");
      return;
    }
    await updateRunFields(runId, {
      status: "RUNNING",
      started_at: now(),
      lease_owner: workerId,
      lease_epoch: Number(runRow.lease_epoch ?? 0) + 1,
      lease_expires_at: new Date(Date.now() + env.run.leaseMs).toISOString(),
      error_code: null,
      error_message: null,
    });
    await addRunEvent(runId, "state", { status: "RUNNING", message: "开始运行" });
    emitRuntimeChanged();
    leaseTimer = startRunLeaseHeartbeat(runId, lockKey);

    let release: ReleaseConfig;
    try {
      release = await loadReleaseConfig(runRow.config_release_id);
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "RELEASE_INVALID", error instanceof Error ? error.message : String(error));
      return;
    }

    const userId = typeof conversation.user_id === "string" ? conversation.user_id : null;
    let agentBundle: AgentBundle;
    try {
      const historyModel = resolveModel(release.modelRoute);
      const history = await loadConversationHistory(runRow.conversation_id, lastMessage, historyModel);
      if (history.length) {
        await addRunEvent(runId, "conversation_history", { message_count: history.length });
      }
      agentBundle = createAgent({
        runId,
        userId,
        appId: asString(conversation.app_id),
        release,
        traceId: runRow.trace_id,
        initialMessages: history.length ? history : undefined,
      });
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "MODEL_CONFIG_INVALID", error instanceof Error ? error.message : String(error));
      return;
    }
    const { agent, state, flag } = agentBundle;
    await addRunEvent(runId, "config", {
      release_id: release.releaseId,
      release_no: release.releaseNo,
      agent_version: `v${release.agentVersion.version}`,
      tools: allowedToolDefs(release).map((tool) => tool.name),
      skills: release.skills.map((skill) => `${skill.name}@${skill.version}`),
    });

    try {
      await agent.prompt(typeof lastMessage.content === "string" ? lastMessage.content : "请处理用户请求");
      await Promise.allSettled(state.pendingEvents);
      if (flag.paused) {
        activeRuns.delete(runId);
        emitRuntimeChanged();
        return;
      }
      const latest = await getRun(runId);
      if (latest.cancel_requested_at) {
        await cancelFinalize(runId, runRow.conversation_id);
        return;
      }
      if (agent.state.errorMessage) {
        await finalizeFailure(runId, runRow.conversation_id, "AGENT_ERROR", agent.state.errorMessage);
        return;
      }
      await finalizeSuccess(runId, runRow.conversation_id, state.finalText);
    } catch (error) {
      const latest = await getRun(runId);
      if (latest.cancel_requested_at) {
        await cancelFinalize(runId, runRow.conversation_id);
        return;
      }
      await finalizeFailure(runId, runRow.conversation_id, "AGENT_EXCEPTION", error instanceof Error ? error.message : String(error));
    }
  } finally {
    clearInterval(leaseTimer);
    await releaseLock(lockKey, workerId).catch(() => undefined);
  }
}

async function resumeApprovedRun(approvalId: string): Promise<void> {
  const approval = await get<Row>("SELECT * FROM approvals WHERE id = ?", approvalId);
  if (!approval || approval.status !== "APPROVED") return;
  const runId = asString(approval.run_id);
  const runRow = await getRun(runId);
  if (runRow.status !== "WAITING_APPROVAL") return;
  if (activeRuns.has(runId)) return;
  const lockKey = `wps-agent:run:${runId}`;
  const acquired = await acquireLock(lockKey, workerId, env.run.leaseMs);
  if (!acquired) return;
  let leaseTimer: NodeJS.Timeout | undefined;
  try {
    const pending = parsePendingState(approval.pending_state ?? runRow.pending_state);
    if (!pending) {
      await finalizeFailure(runId, runRow.conversation_id, "PENDING_STATE_MISSING", "审批挂起状态缺失");
      return;
    }
    if (!(await featureSwitch("write_tools_enabled"))) {
      await updateToolExecution(pending.toolExecutionId, "FAILED");
      await finishStep(pending.stepId, "FAILED", { error: "WRITE_TOOLS_DISABLED" }, "WRITE_TOOLS_DISABLED");
      await finalizeFailure(runId, runRow.conversation_id, "WRITE_TOOLS_DISABLED", "写工具已被运营人员暂停");
      return;
    }
    const conversation = await getConversation(runRow.conversation_id);
    const userId = typeof conversation.user_id === "string" ? conversation.user_id : null;
    const def = getToolDef(pending.toolName);
    if (!def) {
      await finalizeFailure(runId, runRow.conversation_id, "TOOL_NOT_FOUND", `工具 ${pending.toolName} 不存在`);
      return;
    }
    let releaseForResume: ReleaseConfig | undefined;
    if (pending.toolName === SKILL_RUN_TOOL_NAME) {
      try {
        releaseForResume = await loadReleaseConfig(runRow.config_release_id);
      } catch (error) {
        await finalizeFailure(runId, runRow.conversation_id, "RELEASE_INVALID", error instanceof Error ? error.message : String(error));
        return;
      }
    }
    await updateRunFields(runId, {
      status: "RUNNING",
      lease_owner: workerId,
      lease_epoch: Number(runRow.lease_epoch ?? 0) + 1,
      lease_expires_at: new Date(Date.now() + env.run.leaseMs).toISOString(),
      pending_state: null,
    });
    await addRunEvent(runId, "state", { status: "RUNNING", message: "审批通过，恢复执行" });
    emitRuntimeChanged();
    leaseTimer = startRunLeaseHeartbeat(runId, lockKey);
    await updateToolExecution(pending.toolExecutionId, "EXECUTING");
    const result = pending.toolName === SKILL_RUN_TOOL_NAME && releaseForResume
      ? await executeSkillRun(pending.args, releaseForResume.skills, {
          runId,
          userId,
          appId: asString(conversation.app_id),
        })
      : await executeWpsTool(pending.toolName, pending.args, {
          runId,
          userId,
          identity: def.identity,
          appId: asString(conversation.app_id),
          traceId: runRow.trace_id,
        });
    await updateToolExecution(pending.toolExecutionId, result.ok ? "SUCCEEDED" : "FAILED", result);
    await finishStep(pending.stepId, result.ok ? "SUCCEEDED" : "FAILED", result.data, result.errorCode);
    await addRunEvent(runId, "tool_execution_end", {
      tool: pending.toolName,
      tool_call_id: pending.toolCallId,
      status: result.ok ? "SUCCEEDED" : "FAILED",
      summary: result.summary,
      data: result.data,
    });
    await audit({
      actorType: "system",
      actorId: "agent-worker",
      action: "tool.call",
      resourceType: "run",
      resourceId: runId,
      traceId: runRow.trace_id,
      detail: { tool: pending.toolName, tool_call_id: pending.toolCallId, risk: def.risk, approved: true, status: result.ok ? "SUCCEEDED" : "FAILED" },
    });

    const toolResult = toolResultMessage(pending.toolCallId, pending.toolName, result);
    const messages = [...pending.messages, toolResult];
    let release: ReleaseConfig;
    try {
      release = releaseForResume ?? await loadReleaseConfig(runRow.config_release_id);
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "RELEASE_INVALID", error instanceof Error ? error.message : String(error));
      return;
    }
    let agentBundle: AgentBundle;
    try {
      agentBundle = createAgent({
        runId,
        userId,
        appId: asString(conversation.app_id),
        release,
        traceId: runRow.trace_id,
        initialMessages: messages,
      });
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "MODEL_CONFIG_INVALID", error instanceof Error ? error.message : String(error));
      return;
    }
    const { agent, state, flag } = agentBundle;
    try {
      await agent.continue();
      await Promise.allSettled(state.pendingEvents);
      if (flag.paused) {
        activeRuns.delete(runId);
        emitRuntimeChanged();
        return;
      }
      const latest = await getRun(runId);
      if (latest.cancel_requested_at) {
        await cancelFinalize(runId, runRow.conversation_id);
        return;
      }
      if (agent.state.errorMessage) {
        await finalizeFailure(runId, runRow.conversation_id, "AGENT_ERROR", agent.state.errorMessage);
        return;
      }
      await finalizeSuccess(runId, runRow.conversation_id, state.finalText || result.summary);
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "AGENT_EXCEPTION", error instanceof Error ? error.message : String(error));
    }
  } finally {
    clearInterval(leaseTimer);
    await releaseLock(lockKey, workerId).catch(() => undefined);
  }
}

async function resumeInputRun(runId: string, messageId: string): Promise<void> {
  const runRow = await getRun(runId);
  if (runRow.status !== "WAITING_INPUT") return;
  if (activeRuns.has(runId)) return;
  const lockKey = `wps-agent:run:${runId}`;
  const acquired = await acquireLock(lockKey, workerId, env.run.leaseMs);
  if (!acquired) return;
  let leaseTimer: NodeJS.Timeout | undefined;
  try {
    const pending = parsePendingState(runRow.pending_state);
    if (!pending || pending.toolName !== ASK_USER_TOOL_NAME) {
      await finalizeFailure(runId, runRow.conversation_id, "PENDING_STATE_MISSING", "等待输入状态缺失");
      return;
    }
    const message = messageId ? await get<Row>("SELECT * FROM messages WHERE id = ?", messageId) : undefined;
    const answer = asString(message?.content).trim();
    if (!answer) {
      await finalizeFailure(runId, runRow.conversation_id, "USER_INPUT_EMPTY", "没有收到有效的用户回复");
      return;
    }
    const conversation = await getConversation(runRow.conversation_id);
    const userId = typeof conversation.user_id === "string" ? conversation.user_id : null;
    let release: ReleaseConfig;
    try {
      release = await loadReleaseConfig(runRow.config_release_id);
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "RELEASE_INVALID", error instanceof Error ? error.message : String(error));
      return;
    }
    await updateRunFields(runId, {
      status: "RUNNING",
      lease_owner: workerId,
      lease_epoch: Number(runRow.lease_epoch ?? 0) + 1,
      lease_expires_at: new Date(Date.now() + env.run.leaseMs).toISOString(),
      pending_state: null,
    });
    await addRunEvent(runId, "state", { status: "RUNNING", message: "收到用户回复，继续执行" });
    await addRunEvent(runId, "input_received", { message_id: messageId, answer });
    emitRuntimeChanged();
    leaseTimer = startRunLeaseHeartbeat(runId, lockKey);
    const result: ToolExecutionResult = {
      ok: true,
      data: { answer },
      summary: `用户回复：${answer.slice(0, 120)}`,
    };
    await updateToolExecution(pending.toolExecutionId, "SUCCEEDED", result);
    await finishStep(pending.stepId, "SUCCEEDED", result.data);
    await addRunEvent(runId, "tool_execution_end", {
      tool: ASK_USER_TOOL_NAME,
      tool_call_id: pending.toolCallId,
      status: "SUCCEEDED",
      summary: result.summary,
      data: result.data,
    });
    await audit({
      actorType: "system",
      actorId: "agent-worker",
      action: "input.received",
      resourceType: "run",
      resourceId: runId,
      traceId: runRow.trace_id,
      detail: { tool_call_id: pending.toolCallId, message_id: messageId },
    });
    const toolResult = toolResultMessage(pending.toolCallId, ASK_USER_TOOL_NAME, result);
    let agentBundle: AgentBundle;
    try {
      agentBundle = createAgent({
        runId,
        userId,
        appId: asString(conversation.app_id),
        release,
        traceId: runRow.trace_id,
        initialMessages: [...pending.messages, toolResult],
      });
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "MODEL_CONFIG_INVALID", error instanceof Error ? error.message : String(error));
      return;
    }
    const { agent, state, flag } = agentBundle;
    try {
      await agent.continue();
      await Promise.allSettled(state.pendingEvents);
      if (flag.paused) {
        activeRuns.delete(runId);
        emitRuntimeChanged();
        return;
      }
      const latest = await getRun(runId);
      if (latest.cancel_requested_at) {
        await cancelFinalize(runId, runRow.conversation_id);
        return;
      }
      if (agent.state.errorMessage) {
        await finalizeFailure(runId, runRow.conversation_id, "AGENT_ERROR", agent.state.errorMessage);
        return;
      }
      await finalizeSuccess(runId, runRow.conversation_id, state.finalText || "已收到您的回复。");
    } catch (error) {
      await finalizeFailure(runId, runRow.conversation_id, "AGENT_EXCEPTION", error instanceof Error ? error.message : String(error));
    }
  } finally {
    clearInterval(leaseTimer);
    await releaseLock(lockKey, workerId).catch(() => undefined);
  }
}

async function markApprovalRejected(
  approval: Row,
  actorId: string,
  reason: string,
  actorType: "console" | "wps" | "system" = "console",
): Promise<void> {
  const runId = asString(approval.run_id);
  const runRow = await getRun(runId);
  const pending = parsePendingState(approval.pending_state ?? runRow.pending_state);
  await run("UPDATE approvals SET status = 'REJECTED', decided_by = ?, decided_at = ?, reason = ? WHERE id = ?", actorId, now(), reason, asString(approval.id));
  if (pending) {
    await updateToolExecution(pending.toolExecutionId, "FAILED");
    await finishStep(pending.stepId, "CANCELLED", { rejected: true }, "APPROVAL_REJECTED");
  }
  await updateRunFields(runId, {
    status: "CANCELLED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: "APPROVAL_REJECTED",
    error_message: reason || "审批被拒绝",
    pending_state: null,
  });
  await addRunEvent(runId, "approval_rejected", { approval_id: approval.id, reason });
  await addRunEvent(runId, "state", { status: "CANCELLED", message: "审批被拒绝" });
  await enqueueAssistantMessage(runId, runRow.conversation_id, `审批未通过，操作已取消。${reason ? `原因：${reason}` : ""}`);
  await audit({
    actorType,
    actorId,
    action: "approval.reject",
    resourceType: "approval",
    resourceId: asString(approval.id),
    traceId: runRow.trace_id,
    detail: { reason },
  });
  emitRuntimeChanged();
  await drainPendingInputs(runRow.conversation_id);
}

export async function decideApproval(input: {
  approvalId: string;
  decision: "approve" | "reject";
  actorId: string;
  actorWpsUserId?: string | null;
  canOverride?: boolean;
  actorType?: "console" | "wps" | "system";
  reason?: string;
  parameterHash?: string;
}): Promise<Row> {
  const approval = await get<Row>(
    `SELECT a.*, c.user_id AS conversation_user_id
     FROM approvals a
     JOIN runs r ON r.id = a.run_id
     LEFT JOIN conversations c ON c.id = r.conversation_id
     WHERE a.id = ?`,
    input.approvalId,
  );
  if (!approval) throw apiError(404, "APPROVAL_NOT_FOUND", "审批不存在");
  if (approval.status !== "PENDING") {
    throw apiError(409, "APPROVAL_ALREADY_DECIDED", `审批已处理：${asString(approval.status)}`);
  }
  const requesterIds = [asString(approval.requested_by), asString(approval.conversation_user_id)].filter(Boolean);
  const isRequester = Boolean(
    (input.actorWpsUserId && requesterIds.includes(input.actorWpsUserId))
    || requesterIds.includes(input.actorId),
  );
  if (!isRequester && !input.canOverride) {
    throw apiError(403, "APPROVAL_FORBIDDEN", "只有该操作的发起人可以审批");
  }
  if (asString(approval.expires_at) <= now()) {
    await run(
      "UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE id = ? AND status = 'PENDING'",
      now(), "审批已过期", input.approvalId,
    );
    const runId = asString(approval.run_id);
    const runRow = await getRun(runId);
    if (!isFinalStatus(asString(runRow.status))) {
      await finalizeTimedOutRun(runRow, "APPROVAL_EXPIRED", "审批已过期");
    }
    emitRuntimeChanged();
    throw apiError(409, "APPROVAL_EXPIRED", "审批已过期，无法再处理", { run_id: runRow.id });
  }
  if (input.parameterHash && input.parameterHash !== asString(approval.parameter_hash)) {
    throw apiError(409, "PARAMETER_HASH_MISMATCH", "参数哈希与审批记录不一致");
  }
  if (input.decision === "reject") {
    await markApprovalRejected(approval, input.actorId, input.reason ?? "", input.actorType ?? "console");
    return await get<Row>("SELECT * FROM approvals WHERE id = ?", input.approvalId) ?? {};
  }
  const result = await run(
    "UPDATE approvals SET status = 'APPROVED', decided_by = ?, decided_at = ?, reason = ? WHERE id = ? AND status = 'PENDING'",
    input.actorId, now(), input.reason ?? "", input.approvalId,
  );
  if (Number(result.changes) === 0) {
    throw apiError(409, "APPROVAL_ALREADY_DECIDED", "审批已被其他操作处理");
  }
  const updated = await get<Row>("SELECT * FROM approvals WHERE id = ?", input.approvalId);
  if (!updated) throw apiError(500, "APPROVAL_MISSING", "审批记录不存在");
  const runRow = await getRun(asString(updated.run_id));
  await addRunEvent(runRow.id, "approval_approved", { approval_id: input.approvalId, reason: input.reason ?? "" });
  await audit({
    actorType: input.actorType ?? "console",
    actorId: input.actorId,
    action: "approval.approve",
    resourceType: "approval",
    resourceId: input.approvalId,
    traceId: runRow.trace_id,
    detail: { reason: input.reason ?? "" },
  });
  await enqueueOutbox({
    topic: "agent.run.control",
    eventType: "agent.run.approval_resolved",
    key: runRow.id,
    payload: { run_id: runRow.id, action: "approval_resume", approval_id: input.approvalId },
  });
  emitRuntimeChanged();
  return updated;
}

const APPROVAL_OVERRIDE_ROLES = new Set(["platform_admin", "app_admin", "ops"]);

async function decideApprovalFromWps(input: {
  approvalId: string;
  decision: "approve" | "reject";
  actorUserId: string;
  reason?: string;
  parameterHash?: string;
}): Promise<void> {
  const actorUserId = input.actorUserId.trim() || "unknown";
  const wpsUser = await get<Row>("SELECT * FROM users WHERE wps_user_id = ? AND status = 'ACTIVE'", actorUserId);
  const role = asString(wpsUser?.role);
  await decideApproval({
    approvalId: input.approvalId,
    decision: input.decision,
    actorId: wpsUser ? asString(wpsUser.id) : `wps:${actorUserId}`,
    actorWpsUserId: actorUserId,
    canOverride: APPROVAL_OVERRIDE_ROLES.has(role),
    actorType: "wps",
    reason: input.reason ?? "",
    parameterHash: input.parameterHash || undefined,
  });
}

export async function expireApprovals(): Promise<void> {
  const expired = await all<Row>("SELECT * FROM approvals WHERE status = 'PENDING' AND expires_at <= ?", now());
  for (const approval of expired) {
    const approvalResult = await run(
      "UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE id = ? AND status = 'PENDING'",
      now(), "审批超时", asString(approval.id),
    );
    if (Number(approvalResult.changes) === 0) continue;
    const runId = asString(approval.run_id);
    const runRow = await get<Row>("SELECT * FROM runs WHERE id = ?", runId);
    if (runRow && !isFinalStatus(asString(runRow.status))) {
      await finalizeTimedOutRun(runRow, "APPROVAL_EXPIRED", "审批超时");
    }
    await audit({
      actorType: "system",
      actorId: "agent-worker",
      action: "approval.expire",
      resourceType: "approval",
      resourceId: asString(approval.id),
      traceId: asString(runRow?.trace_id),
      detail: { run_id: runId },
    });
  }
  if (expired.length) emitRuntimeChanged();
}

export async function cancelRun(runId: string, actorId: string, reason = "用户取消"): Promise<RunRow> {
  const runRow = await getRun(runId);
  if (isFinalStatus(runRow.status)) throw apiError(409, "RUN_ALREADY_FINISHED", "运行已结束，无法取消");
  await updateRunFields(runId, { cancel_requested_at: now() });
  const active = activeRuns.get(runId);
  if (active) {
    active.abort();
    return getRun(runId);
  }
  if (runRow.status === "WAITING_APPROVAL") {
    const pendingApproval = await get<Row>("SELECT * FROM approvals WHERE run_id = ? AND status = 'PENDING'", runId);
    if (pendingApproval) {
      await run("UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE id = ?", now(), reason, asString(pendingApproval.id));
    }
  }
  await cancelFinalize(runId, runRow.conversation_id);
  await audit({
    actorType: "console",
    actorId,
    action: "run.cancel",
    resourceType: "run",
    resourceId: runId,
    traceId: runRow.trace_id,
    detail: { reason },
  });
  return getRun(runId);
}

export async function retryRun(runId: string, actorId: string): Promise<RunRow> {
  const runRow = await getRun(runId);
  if (!["FAILED", "CANCELLED", "TIMED_OUT"].includes(runRow.status)) {
    throw apiError(409, "RUN_NOT_RETRYABLE", "只有失败或取消的运行可以重试");
  }
  const conversation = await getConversation(runRow.conversation_id);
  const lastMessage = await getLastInboundMessage(runRow.conversation_id);
  if (!lastMessage) throw apiError(409, "NO_INPUT", "没有可重试的用户消息");
  const newRun = await createRun({
    conversation,
    userText: asString(lastMessage.content),
    idempotencyKey: `retry:${runId}:${randomUUID()}`,
    priority: "normal",
  });
  await audit({
    actorType: "console",
    actorId,
    action: "run.retry",
    resourceType: "run",
    resourceId: newRun.id,
    traceId: newRun.trace_id,
    detail: { retry_of: runId },
  });
  return newRun;
}

async function findActiveRun(conversationId: string): Promise<Row | undefined> {
  return get<Row>(
    "SELECT * FROM runs WHERE conversation_id = ? AND status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT') LIMIT 1",
    conversationId,
  );
}


async function createRun(input: {
  conversation: Row;
  userText: string;
  idempotencyKey: string;
  priority?: string;
}): Promise<RunRow> {
  const userId = typeof input.conversation.user_id === "string" ? input.conversation.user_id : "*";
  const quota = await get<{ limit_value: number; window_seconds: number }>(
    "SELECT limit_value, window_seconds FROM quotas WHERE scope_type = 'user' AND scope_id = '*' AND dimension = 'runs_per_hour' LIMIT 1",
  );
  if (quota) {
    const limit = await checkRateLimit(`wps-agent:quota:runs:${userId}`, Number(quota.limit_value), Number(quota.window_seconds));
    if (!limit.allowed) throw apiError(429, "RUN_RATE_LIMITED", "用户运行频率超过配额", { limit: limit.limit, current: limit.current });
  }
  const conversationId = asString(input.conversation.id);
  const conversationKey = asString(input.conversation.conversation_key);
  const botRef = await resolveBotRefForConversation(asString(input.conversation.app_id), asString(input.conversation.bot_id));
  const releaseId = await selectReleaseForConversation(conversationKey, botRef);
  const release = await loadReleaseConfig(releaseId);
  const id = newId("run");
  const traceId = newId("trace");
  const createdAt = now();
  await run(
    `INSERT INTO runs (id, conversation_id, agent_version_id, config_release_id, status, priority, trace_id, idempotency_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?)`,
    id, conversationId, release.agentVersion.id, releaseId, input.priority ?? "normal", traceId, input.idempotencyKey, createdAt, createdAt,
  );
  await addRunEvent(id, "state", { status: "QUEUED", message: "任务已创建" });
  await audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.create",
    resourceType: "run",
    resourceId: id,
    traceId,
    detail: { conversation_id: conversationId, release_id: releaseId, user_text: input.userText.slice(0, 120) },
  });
  await enqueueAssistantMessage(id, conversationId, "已收到，正在处理，请稍候。");
  await enqueueOutbox({
    topic: "agent.run.requested",
    eventType: "agent.run.requested",
    key: `${asString(input.conversation.app_id)}:${conversationKey}`,
    payload: { run_id: id },
  });
  emitRuntimeChanged();
  return getRun(id);
}

async function drainPendingInputs(conversationId: string): Promise<void> {
  const active = await findActiveRun(conversationId);
  if (active) return;
  const pending = await get<Row>(
    "SELECT * FROM run_inputs WHERE conversation_id = ? AND status = 'PENDING' ORDER BY created_at ASC LIMIT 1",
    conversationId,
  );
  if (!pending) return;
  const message = pending.message_id ? await get<Row>("SELECT * FROM messages WHERE id = ?", asString(pending.message_id)) : undefined;
  await run("UPDATE run_inputs SET status = 'CONSUMED', consumed_at = ? WHERE id = ?", now(), asString(pending.id));
  if (!message) return;
  const conversation = await getConversation(conversationId);
  try {
    await createRun({
      conversation,
      userText: asString(message.content),
      idempotencyKey: `input:${asString(pending.id)}`,
    });
  } catch (error) {
    if (error instanceof Error) console.error("[runtime] drain pending input failed", error.message);
  }
}

interface NormalizedEventInput {
  event_id?: string;
  app_id?: string;
  bot_id?: string;
  source?: string;
  type?: string;
  external_message_id?: string;
  conversation?: {
    chat_id?: string;
    chat_type?: string;
    thread_id?: string;
  };
  actor?: {
    user_id?: string;
    display_name?: string;
  };
  content?: {
    text?: string;
    attachments?: MessageAttachment[];
    approval_id?: string;
    decision?: string;
    reason?: string;
    parameter_hash?: string;
  };
  occurred_at?: string;
  lookup_profile?: boolean;
}

function normalizeEvent(raw: unknown): NormalizedEventInput {
  return asObject(raw) as NormalizedEventInput;
}

async function handleMessageEvent(event: NormalizedEventInput, eventId: string): Promise<string | null> {
  const appId = asString(event.app_id, env.appId);
  const botId = asString(event.bot_id, env.botId);
  const actorUserId = asString(event.actor?.user_id, "unknown");
  const actorHint = asString(event.actor?.display_name);
  const displayName = await lookupCachedWpsDisplayName({ appId, userId: actorUserId, hint: actorHint });
  if (displayName) await applyWpsDisplayName(appId, actorUserId, displayName);
  const contentText = asString(event.content?.text).trim();
  const rawAttachments = Array.isArray(event.content?.attachments) ? event.content.attachments : [];
  if (!contentText && !rawAttachments.length) return null;
  const attachments = rawAttachments.length
    ? await resolveMessageAttachments(appId, rawAttachments).catch((error) => rawAttachments.map((item) => ({
        ...item,
        error: error instanceof Error ? error.message : String(error),
      })))
    : [];
  const baseUserText = buildMessageUserText(contentText, attachments).trim();
  if (!baseUserText) return null;
  const attachmentOnly = attachments.length > 0 && !contentText;
  const fallbackTitle = attachments[0]?.name || attachments[0]?.link_url || "收到附件";
  const titleText = (contentText || fallbackTitle).slice(0, 40);
  const chatType = asString(event.conversation?.chat_type, "single");
  const chatId = asString(event.conversation?.chat_id, `chat_${actorUserId}`);
  const threadId = asString(event.conversation?.thread_id);
  const scope = chatType === "group" && threadId ? `group:${threadId}` : chatType === "group" ? "group_user" : "single";
  const scopeUser = chatType === "group" && threadId ? `:shared:${threadId}` : `:${actorUserId}`;
  const conversationKey = `${appId}:${botId}:${chatId}${scopeUser}`;
  const nowIso = now();
  let conversation = await get<Row>("SELECT * FROM conversations WHERE conversation_key = ?", conversationKey);
  if (!conversation) {
    const conversationId = newId("conv");
    await run(
      `INSERT INTO conversations (id, app_id, bot_id, chat_id, chat_type, user_id, user_display_name, scope, conversation_key, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversationId, appId, botId, chatId, chatType, actorUserId, displayName, scope, conversationKey, titleText, nowIso, nowIso,
    );
    conversation = await get<Row>("SELECT * FROM conversations WHERE id = ?", conversationId);
  } else {
    await run(
      "UPDATE conversations SET updated_at = ?, title = CASE WHEN title = '' THEN ? ELSE title END, user_display_name = CASE WHEN ? <> '' THEN ? ELSE user_display_name END WHERE id = ?",
      nowIso, titleText, displayName, displayName, asString(conversation.id),
    );
    conversation = await get<Row>("SELECT * FROM conversations WHERE id = ?", asString(conversation.id));
  }
  if (!conversation) return null;
  const conversationId = asString(conversation.id);
  const pendingRows = attachmentOnly
    ? []
    : await all<Row>(
        `SELECT m.id, m.content
         FROM conversation_pending_inputs p
         JOIN messages m ON m.id = p.message_id
         WHERE p.conversation_id = ?
         ORDER BY p.created_at ASC`,
        conversationId,
      );
  const pendingText = pendingRows.map((row) => asString(row.content)).filter(Boolean).join("\n\n");
  const userText = attachmentOnly ? baseUserText : [baseUserText, pendingText].filter(Boolean).join("\n\n").trim();
  const messageId = newId("msg");
  await run(
    `INSERT INTO messages (id, app_id, conversation_id, direction, wps_message_id, sender_user_id, sender_display_name, content, summary, content_hash, attachments, created_at)
     VALUES (?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?, ?, ?)`,
    messageId, appId, conversationId, event.external_message_id ?? eventId, actorUserId, displayName, userText, userText.slice(0, 120), sha256(userText), json(attachments), nowIso,
  );
  if (!displayName && event.lookup_profile !== false) {
    scheduleWpsDisplayNameResolution({ appId, userId: actorUserId, hint: actorHint });
  }
  let active = await findActiveRun(conversationId);
  if (active && (await expireStaleActiveRun(active))) active = undefined;
  if (attachmentOnly) {
    await run(
      "INSERT INTO conversation_pending_inputs (id, conversation_id, message_id, created_at) VALUES (?, ?, ?, ?)",
      newId("pnd"), conversationId, messageId, nowIso,
    );
    await enqueueAssistantMessage("", conversationId, buildAttachmentIntentPrompt(attachments));
    return active ? asString(active.id) : null;
  }
  if (pendingRows.length) {
    await run("DELETE FROM conversation_pending_inputs WHERE conversation_id = ?", conversationId);
  }
  if (active) {
    if (active.status === "WAITING_INPUT") {
      await enqueueOutbox({
        topic: "agent.run.control",
        eventType: "agent.run.input_resume",
        key: asString(active.id),
        payload: { run_id: asString(active.id), action: "input_resume", message_id: messageId },
      });
      return asString(active.id);
    }
    if (active.status === "WAITING_APPROVAL") {
      const pendingApproval = await get<Row>(
        "SELECT id FROM approvals WHERE run_id = ? AND status = 'PENDING' ORDER BY created_at DESC LIMIT 1",
        asString(active.id),
      );
      const command = parseApprovalCommand(contentText);
      if (pendingApproval && command && (!command.approvalId || command.approvalId === asString(pendingApproval.id))) {
        await enqueueOutbox({
          topic: "agent.run.control",
          eventType: "agent.run.approval_command",
          key: asString(active.id),
          payload: {
            run_id: asString(active.id),
            action: "approval_decision",
            approval_id: asString(pendingApproval.id),
            decision: command.decision,
            reason: command.reason ?? "",
            actor_user_id: actorUserId,
            message_id: messageId,
          },
        });
        return asString(active.id);
      }
    }
    const kind = active.status === "RUNNING" ? "steer" : "follow_up";
    await run(
      "INSERT INTO run_inputs (id, conversation_id, run_id, message_id, kind, status, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?)",
      newId("input"), conversationId, asString(active.id), messageId, kind, nowIso,
    );
    await enqueueOutbox({
      topic: "agent.run.control",
      eventType: `agent.run.${kind}`,
      key: asString(active.id),
      payload: { run_id: asString(active.id), action: kind, message_id: messageId },
    });
    return asString(active.id);
  }
  try {
    const created = await createRun({
      conversation,
      userText,
      idempotencyKey: `inbound:${eventId}`,
    });
    return created.id;
  } catch (error) {
    await audit({
      actorType: "system",
      actorId: "wps-ingress",
      action: "run.create.failed",
      resourceType: "event",
      resourceId: eventId,
      detail: { message: error instanceof Error ? error.message : String(error) },
    });
    return null;
  }
}

async function handleNormalizedEvent(payload: Record<string, unknown>): Promise<void> {
  const eventId = asString(payload.inbound_event_id) || asString(payload.event_id);
  if (!eventId) return;
  const event = normalizeEvent(payload.normalized ?? payload);
  const type = asString(event.type, "message.user");
  const appId = asString(event.app_id, env.appId);
  const externalId = asString(event.external_message_id) || eventId;
  const conversation = event.conversation ?? {};
  const actor = event.actor ?? {};
  await run(
    "UPDATE inbound_events SET status = 'PROCESSED' WHERE app_id = ? AND external_event_id = ?",
    appId, externalId,
  );
  if (type === "message.user" || type === "message" || type === "bot.message") {
    await handleMessageEvent(event, eventId);
    return;
  }
  if (type === "card.action") {
    const approvalId = asString(event.content?.approval_id);
    const decision = asString(event.content?.decision);
    if (approvalId && (decision === "approve" || decision === "reject")) {
      const actorUserId = asString(actor.user_id, "unknown");
      try {
        await decideApprovalFromWps({
          approvalId,
          decision,
          actorUserId,
          reason: asString(event.content?.reason),
          parameterHash: asString(event.content?.parameter_hash) || undefined,
        });
      } catch (error) {
        await audit({
          actorType: "wps",
          actorId: actorUserId,
          action: "approval.decision.denied",
          resourceType: "approval",
          resourceId: approvalId,
          detail: { message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
    return;
  }
  await audit({
    actorType: "system",
    actorId: "wps-ingress",
    action: "event.received",
    resourceType: "event",
    resourceId: eventId,
    detail: { type, conversation: asString(conversation.chat_id) },
  });
}

export async function ingestInboundEvent(input: {
  appId?: string;
  botId?: string;
  source: string;
  externalEventId?: string;
  type: string;
  normalized: Record<string, unknown>;
  rawPayload?: string;
}): Promise<{ inboundId: string; duplicate: boolean; eventId: string }> {
  const appId = input.appId ?? env.appId;
  const externalEventId = input.externalEventId ?? newId("evt");
  const existing = await get<Row>("SELECT * FROM inbound_events WHERE app_id = ? AND external_event_id = ?", appId, externalEventId);
  if (existing) return { inboundId: asString(existing.id), duplicate: true, eventId: externalEventId };
  const inboundId = newId("in");
  const normalized: Record<string, unknown> = {
    event_id: externalEventId,
    app_id: appId,
    bot_id: input.botId ?? env.botId,
    source: input.source,
    type: input.type,
    ...input.normalized,
  };
  let rawRef: string | null = null;
  let fallbackRaw: string | null = input.rawPayload ?? null;
  if (input.rawPayload) {
    try {
      rawRef = await putObject(`inbound/raw/${inboundId}.json`, input.rawPayload, "application/json");
      fallbackRaw = null;
    } catch {
      // object storage unavailable: keep payload in database
    }
  }
  await transaction(async () => {
    await run(
      `INSERT INTO inbound_events (id, app_id, external_event_id, source, type, conversation_key, actor_user_id, normalized, raw_payload, raw_payload_ref, status, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?)`,
      inboundId, appId, externalEventId, input.source, input.type,
      asString(asObject(normalized.conversation).chat_id),
      asString(asObject(normalized.actor).user_id),
      json(normalized), fallbackRaw, rawRef, now(),
    );
    await enqueueOutbox({
      topic: "wps.inbound.normalized",
      eventType: "wps.inbound.normalized",
      key: `${appId}:${asString(asObject(normalized.conversation).chat_id)}`,
      payload: { inbound_event_id: inboundId, event_id: externalEventId, normalized },
    });
  });
  return { inboundId, duplicate: false, eventId: externalEventId };
}

export async function simulateMessage(input: { text: string; userId?: string; chatId?: string; appRef?: string; appId?: string }): Promise<{ run_id: string | null; conversation_id: string | null; event_id: string }> {
  const userId = input.userId ?? "unknown";
  const chatId = input.chatId ?? `chat_${userId}`;
  const appRow = input.appRef || input.appId ? await getAppRow(input.appRef || input.appId || "") : await getPrimaryApp();
  if (!appRow) throw apiError(422, "APP_REQUIRED", "请先创建并启用 WPS 应用");
  const botRow = await resolveBotForApp(appRow);
  if (!botRow) throw apiError(422, "BOT_REQUIRED", "该应用尚未关联应用机器人，请先指定默认 Agent");
  const appId = asString(appRow.app_id);
  const botId = asString(botRow.bot_id);
  const event: Record<string, unknown> = {
    app_id: appId,
    bot_id: botId,
    source: "bot_callback",
    type: "message.user",
    external_message_id: newId("wpsmsg"),
    conversation: { chat_id: chatId, chat_type: "single" },
    actor: { user_id: userId, display_name: userId },
    content: { text: input.text },
    occurred_at: now(),
    lookup_profile: false,
  };
  const conversationKey = `${appId}:${botId}:${chatId}:${userId}`;
  const existingConv = await get<Row>("SELECT * FROM conversations WHERE conversation_key = ?", conversationKey);
  const existingRun = existingConv
    ? await get<Row>("SELECT * FROM runs WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1", asString(existingConv.id))
    : undefined;
  const existingStatus = asString(existingRun?.status);
  const ingested = await ingestInboundEvent({
    appId,
    botId,
    source: "bot_callback",
    type: "message.user",
    externalEventId: event.external_message_id as string,
    normalized: event,
    rawPayload: JSON.stringify(event),
  });
  await kickOutbox();
  if (existingConv && existingRun && ["WAITING_APPROVAL", "WAITING_INPUT"].includes(existingStatus)) {
    return { run_id: asString(existingRun.id), conversation_id: asString(existingConv.id), event_id: ingested.eventId };
  }
  const deadline = Date.now() + 8000;
  let conv: Row | undefined;
  let runRow: Row | undefined;
  while (Date.now() < deadline) {
    conv = await get<Row>("SELECT * FROM conversations WHERE conversation_key = ?", conversationKey);
    if (conv) {
      const candidate = await get<Row>("SELECT * FROM runs WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1", asString(conv.id));
      if (candidate && (!existingRun || asString(candidate.id) !== asString(existingRun.id))) {
        runRow = candidate;
        break;
      }
    }
    const delay = Promise.withResolvers<void>();
    setTimeout(delay.resolve, 100);
    await delay.promise;
  }
  return { run_id: runRow ? asString(runRow.id) : null, conversation_id: conv ? asString(conv.id) : null, event_id: ingested.eventId };
}

async function deliverOutbound(payload: Record<string, unknown>): Promise<void> {
  const commandId = asString(payload.command_id) || newId("cmd");
  const conversationId = asString(payload.conversation_id);
  const conversation = await get<Row>("SELECT * FROM conversations WHERE id = ?", conversationId);
  if (!conversation) throw new Error(`conversation not found for outbound command ${commandId}`);
  const appId = asString(payload.app_id) || asString(conversation.app_id);
  const botId = asString(payload.bot_id) || asString(conversation.bot_id);
  const content = asString(payload.content);
  const kind = asString(payload.kind, "message");
  const existing = await get<Row>("SELECT * FROM outbound_messages WHERE command_id = ?", commandId);
  if (existing && existing.status === "SENT") return;
  if (!existing) {
    await run(
      `INSERT INTO outbound_messages
        (id, command_id, app_id, bot_id, conversation_id, kind, content, status, attempts, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?)`,
      newId("out"), commandId, appId, botId, conversationId, kind, content, now(),
    );
  }
  await run("UPDATE outbound_messages SET attempts = attempts + 1 WHERE command_id = ?", commandId);
  const chatId = asString(conversation.chat_id);
  const text = content;
  const result = await executeWpsTool("wps_im_message_send", { chat_id: chatId, text }, {
    identity: "app",
    userId: typeof conversation.user_id === "string" ? conversation.user_id : null,
    appId,
    traceId: `outbound:${commandId}`,
  });
  if (!result.ok) {
    const message = result.summary || result.errorCode || "outbound send failed";
    await run("UPDATE outbound_messages SET status = 'FAILED', last_error = ? WHERE command_id = ?", message, commandId);
    throw new Error(message);
  }
  const externalMessageId = asString(asObject(result.data).message_id) || asString(asObject(result.data).msgid) || asString(asObject(result.data).id) || newId("wps_out");
  await run(
    "UPDATE outbound_messages SET status = 'SENT', external_message_id = ?, last_error = NULL, sent_at = ? WHERE command_id = ?",
    externalMessageId, now(), commandId,
  );
  if (kind === "message" || kind === "approval_card") {
    await run(
      `INSERT INTO messages (id, app_id, conversation_id, direction, sender_user_id, content, summary, content_hash, created_at)
       VALUES (?, ?, ?, 'outbound', 'bot', ?, ?, ?, ?)`,
      newId("msg"), appId, conversationId, content, content.slice(0, 120), sha256(content), now(),
    );
  }
  emitRuntimeChanged();
}

export function initRuntime(): void {
  registerOutboxHandler("wps.inbound.normalized", async (_event, payload) => {
    const normalized = asObject(payload.normalized);
    await handleNormalizedEvent({ ...normalized, inbound_event_id: payload.inbound_event_id, event_id: payload.event_id });
  });
  registerOutboxHandler("agent.run.requested", async (_event, payload) => {
    const runId = asString(payload.run_id);
    if (runId) await executeRun(runId);
  });
  registerOutboxHandler("agent.run.control", async (_event, payload) => {
    const action = asString(payload.action);
    const runId = asString(payload.run_id);
    if (action === "approval_resume") {
      await resumeApprovedRun(asString(payload.approval_id));
      return;
    }
    if (action === "input_resume") {
      await resumeInputRun(asString(payload.run_id), asString(payload.message_id));
      return;
    }
    if (action === "approval_decision") {
      const approvalId = asString(payload.approval_id);
      const decision = asString(payload.decision);
      if (approvalId && (decision === "approve" || decision === "reject")) {
        try {
          await decideApprovalFromWps({
            approvalId,
            decision,
            actorUserId: asString(payload.actor_user_id, "unknown"),
            reason: asString(payload.reason),
          });
        } catch (error) {
          await audit({
            actorType: "wps",
            actorId: asString(payload.actor_user_id, "unknown"),
            action: "approval.decision.denied",
            resourceType: "approval",
            resourceId: approvalId,
            detail: { message: error instanceof Error ? error.message : String(error) },
          });
        }
      }
      return;
    }
    if (action === "cancel" && runId) {
      const runRow = await get<Row>("SELECT * FROM runs WHERE id = ?", runId);
      if (runRow && !isFinalStatus(asString(runRow.status))) {
        const active = activeRuns.get(runId);
        if (active) active.abort();
      }
      return;
    }
    if (action === "steer" || action === "follow_up") {
      await addRunEvent(runId, "input_queued", { kind: action, message_id: payload.message_id });
    }
  });
  registerOutboxHandler("wps.outbound.commands", async (_event, payload) => {
    await deliverOutbound(payload);
  });
  registerOutboxHandler("platform.config.changed", (_event, payload) => {
    emitSse("config", "config.changed", payload);
    emitRuntimeChanged();
  });
  const runReaper = () => {
    void reapStaleRuns().catch((error) => {
      if (env.nodeEnv !== "test") console.error("[runtime] reap stale runs failed", error instanceof Error ? error.message : error);
    });
  };
  runReaper();
  setInterval(runReaper, env.run.reaperIntervalMs).unref?.();
}

type TestStep = {
  type: string;
  tool?: string;
  status: string;
  message?: string;
};

async function loadVersionReleaseConfig(agentVersionId: string): Promise<ReleaseConfig> {
  const agentVersion = await get<AgentVersionRow>("SELECT * FROM agent_versions WHERE id = ?", agentVersionId);
  if (!agentVersion) throw apiError(404, "AGENT_VERSION_NOT_FOUND", "Agent 版本不存在");
  const policyRow = await get<Row>("SELECT * FROM tool_policies WHERE id = ?", agentVersion.tool_policy_id);
  const routeRow = await get<Row>("SELECT * FROM model_routes WHERE id = ?", agentVersion.model_route_id);
  const skillIds = (await all<{ skill_package_id: string }>("SELECT skill_package_id FROM agent_version_skills WHERE agent_version_id = ?", agentVersionId)).map((row) => row.skill_package_id);
  const pluginIds = (await all<{ plugin_id: string }>("SELECT plugin_id FROM agent_version_plugins WHERE agent_version_id = ?", agentVersionId)).map((row) => row.plugin_id);
  const mcpIds = (await all<{ mcp_server_id: string }>("SELECT mcp_server_id FROM agent_version_mcp WHERE agent_version_id = ?", agentVersionId)).map((row) => row.mcp_server_id);
  const skillRows = await Promise.all(skillIds.map((id) => get<Row>("SELECT id, name, version, description, manifest, checksum, source_ref, status, review_status FROM skill_packages WHERE id = ?", id)));
  const pluginRows = await Promise.all(pluginIds.map((id) => get<Row>("SELECT id, name, version, trust_level FROM pi_plugins WHERE id = ?", id)));
  const mcpRows = await Promise.all(mcpIds.map((id) => get<Row>("SELECT id, name, status, tools_snapshot, domains FROM mcp_servers WHERE id = ?", id)));
  const skills = skillRows
    .filter((row): row is Row => row !== undefined && asString(row.review_status) === "APPROVED" && asString(row.status) === "ENABLED")
    .map((row) => releaseSkillFromRow(row));
  const plugins = pluginRows
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({ id: asString(row.id), name: asString(row.name), version: asString(row.version), trust_level: asString(row.trust_level) }));
  const mcpServers = mcpRows
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({
      id: asString(row.id),
      name: asString(row.name),
      status: asString(row.status, "ENABLED"),
      tools_snapshot: parseJson<unknown>(row.tools_snapshot, []),
      domains: parseStringArray(row.domains),
    }));
  return {
    releaseId: "test",
    releaseNo: 0,
    agentVersion,
    modelRoute: routeRow ?? {},
    toolPolicy: {
      id: asString(policyRow?.id),
      allowlist: parseStringArray(policyRow?.allowlist),
      denylist: parseStringArray(policyRow?.denylist),
      approvalRules: parseJson<Record<string, unknown>>(policyRow?.approval_rules, {}),
      limits: parseJson<Record<string, unknown>>(policyRow?.limits, {}),
    },
    skills,
    plugins,
    mcpServers,
  };
}

export async function testAgentVersion(input: {
  agentVersionId: string;
  message: string;
  userId?: string;
}): Promise<{ reply: string; steps: TestStep[]; tools: string[]; policy: string[] }> {
  const release = await loadVersionReleaseConfig(input.agentVersionId);
  const defaultApp = await getPrimaryApp();
  const testAppId = asString(defaultApp?.app_id) || env.appId;
  const allowed = allowedToolDefs(release);
  const steps: TestStep[] = [];
  const policy: string[] = [];
  const testTools: AgentTool[] = allowed.map((def) => ({
    name: def.name,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    execute: async (_toolCallId, params) => {
      const args = asArgs(params);
      const result = def.name === ASK_USER_TOOL_NAME
        ? { ok: true, data: { question: asString(args.question), options: Array.isArray(args.options) ? args.options : [], note: "测试模式不等待用户输入" }, summary: "测试模式模拟用户提问" }
        : def.name === SKILL_RUN_TOOL_NAME
        ? await executeSkillRun(args, release.skills, { userId: input.userId ?? "test-user", appId: testAppId })
        : await executeWpsTool(def.name, args, { userId: input.userId ?? "test-user", identity: def.identity, appId: testAppId, traceId: "test" });
      steps.push({ type: "tool", tool: def.name, status: result.ok ? "SUCCEEDED" : "FAILED", message: result.summary });
      return {
        content: [{ type: "text", text: result.ok ? JSON.stringify(result.data) : JSON.stringify({ error: result.errorCode, message: result.summary }) }],
        details: result.data,
        isError: !result.ok,
      };
    },
  }));
  let finalText = "";
  let blockedWrite = false;
  const model = resolveModel(release.modelRoute);
  const agent = new Agent({
    initialState: { systemPrompt: buildSystemPrompt(release), model, tools: testTools },
    streamFn: createStreamFn(release.modelRoute),
    beforeToolCall: async (context: BeforeToolCallContext) => {
      const def = allowed.find((tool) => tool.name === context.toolCall.name) ?? getToolDef(context.toolCall.name);
      if (!def) {
        policy.push(`deny:${context.toolCall.name}:unknown_tool`);
        return { block: true, reason: "工具不存在", terminate: true };
      }
      if (def.risk === "write" || def.risk === "high-risk") {
        blockedWrite = true;
        policy.push(`block:${def.name}:write_requires_approval`);
        steps.push({ type: "policy", tool: def.name, status: "BLOCKED", message: "测试模式不执行写工具；发布后需审批" });
        return { block: true, reason: "测试模式不执行写工具，发布后需审批", terminate: true };
      }
      policy.push(`allow:${def.name}:read`);
      return undefined;
    },
    finishTurn: async () => (blockedWrite ? { action: "end" } : undefined),
  });
  agent.subscribe((event: AgentEvent) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      const text = contentToText(event.message.content);
      if (text) finalText = text;
    }
    if (event.type === "tool_execution_start") {
      steps.push({ type: "tool", tool: event.toolName, status: "RUNNING" });
    }
  });
  try {
    await agent.prompt(input.message);
  } catch (error) {
    finalText = error instanceof Error ? error.message : String(error);
  }
  return {
    reply: finalText || (blockedWrite ? "该操作需要审批，测试模式不会执行写工具；发布后可在审批中心验证。" : "测试完成，但没有生成回复。"),
    steps,
    tools: allowed.map((tool) => tool.name),
    policy,
  };
}

export function runStatusLabel(status: string): string {
  const labels: Record<string, string> = {
    QUEUED: "排队中",
    RUNNING: "运行中",
    WAITING_APPROVAL: "等待审批",
    WAITING_INPUT: "等待输入",
    SUCCEEDED: "成功",
    FAILED: "失败",
    CANCELLED: "已取消",
    TIMED_OUT: "超时",
  };
  return labels[status] ?? status;
}

export async function buildRunDetail(runId: string): Promise<Record<string, unknown> | null> {
  const runRow = await get<Row>("SELECT * FROM runs WHERE id = ?", runId);
  if (!runRow) return null;
  const [conversation, steps, events, toolExecutions, approvals, release] = await Promise.all([
    get<Row>("SELECT * FROM conversations WHERE id = ?", asString(runRow.conversation_id)),
    all<Row>("SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq ASC", runId),
    all<Row>("SELECT * FROM run_events WHERE run_id = ? ORDER BY seq ASC", runId),
    all<Row>("SELECT * FROM tool_executions WHERE run_id = ? ORDER BY started_at ASC", runId),
    all<Row>("SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at DESC", runId),
    get<Row>("SELECT id, release_no, status, agent_version_id FROM config_releases WHERE id = ?", asString(runRow.config_release_id)),
  ]);
  return {
    run: {
      id: asString(runRow.id),
      status: asString(runRow.status),
      status_label: runStatusLabel(asString(runRow.status)),
      conversation_id: asString(runRow.conversation_id),
      agent_version_id: asString(runRow.agent_version_id),
      config_release_id: asString(runRow.config_release_id),
      release_no: release?.release_no ?? null,
      trace_id: asString(runRow.trace_id),
      started_at: runRow.started_at,
      finished_at: runRow.finished_at,
      created_at: runRow.created_at,
      error_code: runRow.error_code,
      error_message: runRow.error_message,
      cancel_requested_at: runRow.cancel_requested_at,
      checkpoint_step: runRow.checkpoint_step,
    },
    conversation: conversation ? {
      id: conversation.id,
      chat_id: conversation.chat_id,
      chat_type: conversation.chat_type,
      user_id: conversation.user_id,
      user_display_name: conversation.user_display_name,
      title: conversation.title,
    } : null,
    steps: steps.map((step) => ({ ...step, input_summary: parseJson(step.input_summary, null), result_summary: parseJson(step.result_summary, null) })),
    events: events.map((event) => ({ ...event, payload: parseJson(event.payload, {}) })),
    tool_executions: toolExecutions,
    approvals: approvals.map((approval) => ({ ...approval, parameter_summary: parseJson(approval.parameter_summary, {}) })),
  };
}
