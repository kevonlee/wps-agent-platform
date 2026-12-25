import { createHash, randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentEvent, AgentMessage, AgentTool, BeforeToolCallContext } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import type { AssistantMessage, FauxResponseFactory, JsonObject, ToolCall, ToolResultMessage, TranscriptContext } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@wps-agent/contracts";
import { env } from "./env.js";
import { all, get, json, newId, now, parseJson, run, transaction } from "./db.js";
import type { RunRow, AgentVersionRow } from "./types.js";
import {
  executeMockTool,
  getToolDef,
  parameterHash,
  sha256,
  type ToolArgs,
  type ToolContext,
  type ToolExecutionResult,
} from "./catalog.js";
import { audit } from "./audit.js";
import { emitRuntimeChanged, emitSse, enqueueOutbox, kickOutbox, markProcessed, registerOutboxHandler } from "./events.js";
import { apiError } from "./http.js";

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
  skills: Array<{ id: string; name: string; version: string; description: string }>;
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
}

interface ActiveRunHandle {
  abort: () => void;
  pausedForApproval?: boolean;
}

const activeRuns = new Map<string, ActiveRunHandle>();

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
  };
}

function nextSeq(runId: string): number {
  const row = get<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM run_events WHERE run_id = ?", runId);
  return Number(row?.max_seq ?? 0) + 1;
}

function nextStepSeq(runId: string): number {
  const row = get<{ max_seq: number | null }>("SELECT MAX(seq) AS max_seq FROM run_steps WHERE run_id = ?", runId);
  return Number(row?.max_seq ?? 0) + 1;
}

export function addRunEvent(runId: string, type: string, payload: unknown): void {
  const seq = nextSeq(runId);
  const createdAt = now();
  run(
    "INSERT INTO run_events (id, run_id, seq, type, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    newId("evt"), runId, seq, type, json(payload), createdAt,
  );
  emitSse(`run:${runId}`, type, { seq, payload, created_at: createdAt });
}

function updateRunFields(runId: string, fields: Record<string, string | number | null>): void {
  const keys = Object.keys(fields).filter((key) => /^[a-z_]+$/.test(key));
  if (!keys.length) return;
  const clauses = keys.map((key) => `${key} = ?`);
  const values = keys.map((key) => fields[key] ?? null);
  run(`UPDATE runs SET ${clauses.join(", ")}, updated_at = ? WHERE id = ?`, ...values, now(), runId);
}

function currentReleaseId(): string | null {
  const state = get<{ active_release_id: string | null; canary_release_id: string | null; canary_percent: number }>(
    "SELECT active_release_id, canary_release_id, canary_percent FROM deployment_state WHERE id = 1",
  );
  return state?.active_release_id ?? null;
}

export function selectReleaseForConversation(conversationKey: string): string {
  const state = get<{ active_release_id: string | null; canary_release_id: string | null; canary_percent: number }>(
    "SELECT active_release_id, canary_release_id, canary_percent FROM deployment_state WHERE id = 1",
  );
  if (!state) throw apiError(500, "DEPLOYMENT_NOT_INITIALIZED", "部署尚未初始化");
  if (state.canary_release_id && state.canary_percent > 0) {
    const bucket = createHash("sha1").update(conversationKey).digest()[0] % 100;
    if (bucket < state.canary_percent) return state.canary_release_id;
  }
  if (!state.active_release_id) throw apiError(500, "NO_ACTIVE_RELEASE", "没有激活的配置发布");
  return state.active_release_id;
}

export function loadReleaseConfig(releaseId: string): ReleaseConfig {
  const release = get<Row>("SELECT * FROM config_releases WHERE id = ?", releaseId);
  if (!release) throw apiError(404, "RELEASE_NOT_FOUND", "配置发布不存在");
  const agentVersion = get<AgentVersionRow>("SELECT * FROM agent_versions WHERE id = ?", asString(release.agent_version_id));
  if (!agentVersion) throw apiError(500, "AGENT_VERSION_MISSING", "配置发布引用的 Agent 版本不存在");
  const policyRow = get<Row>("SELECT * FROM tool_policies WHERE id = ?", asString(release.tool_policy_id));
  const routeRow = get<Row>("SELECT * FROM model_routes WHERE id = ?", asString(release.model_route_id));
  const skillIds = parseStringArray(release.skill_ids);
  const pluginIds = parseStringArray(release.plugin_ids);
  const mcpIds = parseStringArray(release.mcp_ids);
  const skills = skillIds
    .map((id) => get<Row>("SELECT id, name, version, description FROM skill_packages WHERE id = ?", id))
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({ id: asString(row.id), name: asString(row.name), version: asString(row.version), description: asString(row.description) }));
  const plugins = pluginIds
    .map((id) => get<Row>("SELECT id, name, version, trust_level FROM pi_plugins WHERE id = ?", id))
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({ id: asString(row.id), name: asString(row.name), version: asString(row.version), trust_level: asString(row.trust_level) }));
  const mcpServers = mcpIds
    .map((id) => get<Row>("SELECT id, name, status, tools_snapshot, domains FROM mcp_servers WHERE id = ?", id))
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

function allowedToolDefs(release: ReleaseConfig): ToolDefinition[] {
  const enabledMcpTools = new Set<string>();
  for (const server of release.mcpServers) {
    if (server.status !== "ENABLED") continue;
    const snapshot = server.tools_snapshot;
    const tools = Array.isArray(snapshot) ? snapshot : parseJson<unknown>(snapshot, []);
    if (!Array.isArray(tools)) continue;
    for (const tool of tools) {
      const obj = asObject(tool);
      if (typeof obj.name === "string") enabledMcpTools.add(obj.name);
    }
  }
  const allowed = release.toolPolicy.allowlist.length ? new Set(release.toolPolicy.allowlist) : enabledMcpTools;
  const denied = new Set(release.toolPolicy.denylist);
  const result: ToolDefinition[] = [];
  for (const name of enabledMcpTools) {
    if (!allowed.has(name) || denied.has(name)) continue;
    const def = getToolDef(name);
    if (def) result.push(def);
  }
  return result;
}

function buildSystemPrompt(release: ReleaseConfig): string {
  const skillText = release.skills.length
    ? `\n已启用 Skill：\n${release.skills.map((skill) => `- ${skill.name} v${skill.version}: ${skill.description}`).join("\n")}`
    : "";
  return `${release.agentVersion.system_prompt}${skillText}`;
}

function getConversation(conversationId: string): Row {
  const conversation = get<Row>("SELECT * FROM conversations WHERE id = ?", conversationId);
  if (!conversation) throw apiError(404, "CONVERSATION_NOT_FOUND", "会话不存在");
  return conversation;
}

function getRun(runId: string): RunRow {
  const row = get<RunRow>("SELECT * FROM runs WHERE id = ?", runId);
  if (!row) throw apiError(404, "RUN_NOT_FOUND", "运行记录不存在");
  return row;
}

function startStep(input: {
  runId: string;
  type: string;
  status: string;
  toolName?: string;
  toolCallId?: string;
  identityType?: string;
  inputHash?: string;
  inputSummary?: unknown;
}): string {
  const id = newId("step");
  run(
    `INSERT INTO run_steps (id, run_id, seq, type, status, tool_name, tool_call_id, identity_type, input_hash, input_summary, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, input.runId, nextStepSeq(input.runId), input.type, input.status,
    input.toolName ?? null, input.toolCallId ?? null, input.identityType ?? null,
    input.inputHash ?? null, input.inputSummary === undefined ? null : JSON.stringify(input.inputSummary).slice(0, 4000), now(),
  );
  return id;
}

function finishStep(stepId: string, status: string, resultSummary: unknown, errorCode?: string): void {
  run(
    "UPDATE run_steps SET status = ?, result_summary = ?, error_code = ?, finished_at = ? WHERE id = ?",
    status,
    resultSummary === undefined ? null : JSON.stringify(resultSummary).slice(0, 4000),
    errorCode ?? null,
    now(),
    stepId,
  );
}

function recordToolStart(input: {
  runId: string;
  toolName: string;
  toolCallId: string;
  args: ToolArgs;
  identityType: string;
  status?: string;
}): { stepId: string; toolExecutionId: string; hash: string; existing: boolean } {
  const hash = parameterHash(input.args);
  const existing = get<Row>("SELECT * FROM tool_executions WHERE run_id = ? AND tool_call_id = ?", input.runId, input.toolCallId);
  if (existing) {
    return {
      stepId: asString(existing.step_id),
      toolExecutionId: asString(existing.id),
      hash,
      existing: true,
    };
  }
  const stepId = startStep({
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
  run(
    `INSERT INTO tool_executions (id, run_id, step_id, tool_call_id, tool_name, identity_type, identity_id, parameter_hash, status, started_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    toolExecutionId, input.runId, stepId, input.toolCallId, input.toolName, input.identityType,
    input.identityType === "delegated" ? "user" : env.appId,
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

function updateToolExecution(toolExecutionId: string, status: string, result?: ToolExecutionResult): void {
  run(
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

function toolResultToText(message: ToolResultMessage | Row): string {
  const content = Array.isArray(message.content) ? message.content : [];
  const text = contentToText(content);
  if (message.isError) return `工具调用失败：${text}`;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const data = asObject(parsed);
    if (Array.isArray(data.items)) return `查询结果：共 ${data.items.length} 项。`;
    if (typeof data.title === "string") return `操作完成：${data.title}`;
    return text.slice(0, 800);
  } catch {
    return text.slice(0, 800);
  }
}

function isToolAllowed(def: ToolDefinition, allowed: ToolDefinition[]): boolean {
  return allowed.some((tool) => tool.name === def.name);
}

function featureSwitch(key: string): boolean {
  const row = get<{ enabled: number }>("SELECT enabled FROM feature_switches WHERE key = ?", key);
  return row ? Number(row.enabled) === 1 : true;
}

function defaultStartTime(text: string): { startAt: string; endAt: string; title: string } {
  let date = new Date();
  if (text.includes("明天") || text.toLowerCase().includes("tomorrow")) {
    date.setDate(date.getDate() + 1);
  } else if (text.includes("后天")) {
    date.setDate(date.getDate() + 2);
  }
  const hourMatch = text.match(/(\d{1,2})\s*点|(\d{1,2}):(\d{2})/);
  const hour = hourMatch ? Number(hourMatch[1] ?? hourMatch[2] ?? 10) : 10;
  const minute = hourMatch && hourMatch[3] ? Number(hourMatch[3]) : 0;
  date.setHours(Math.min(23, Math.max(0, hour)), Math.min(59, Math.max(0, minute)), 0, 0);
  if (date.getTime() < Date.now()) date.setDate(date.getDate() + 1);
  const end = new Date(date.getTime() + 60 * 60 * 1000);
  const titleMatch = text.match(/(?:新建|创建|安排)(?:一个)?(.{1,28}?)(?:日程|会议)/);
  let title = titleMatch?.[1]?.trim() || "新建日程";
  title = title.replace(/^(?:今天|明天|后天|本周|下周).*?的/, "").trim() || title;
  if (text.includes("会议") && !title.endsWith("会议")) title = `${title}会议`;
  return { startAt: date.toISOString(), endAt: end.toISOString(), title };
}

function chooseToolResponse(context: TranscriptContext, allowed: ToolDefinition[]): AssistantMessage {
  const messages = context.messages;
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === "user") {
      lastUserIndex = i;
      break;
    }
  }
  const lastUser = lastUserIndex >= 0 ? messages[lastUserIndex] : undefined;
  const userText = lastUser ? contentToText(lastUser.content) : "";
  const afterUser = lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : [];
  const toolResults = afterUser.filter((message): message is ToolResultMessage => message.role === "toolResult");
  if (toolResults.length > 0) {
    const lastResult = toolResults[toolResults.length - 1];
    return fauxAssistantMessage(`已完成工具调用。${toolResultToText(lastResult)}`);
  }

  const lower = userText.toLowerCase();
  const hasTool = (name: string) => allowed.some((tool) => tool.name === name);
  const assistantTool = (name: string, args: JsonObject) => {
    if (!hasTool(name)) return fauxAssistantMessage("当前 Agent 工具策略未允许该操作，请联系管理员调整 allowlist。");
    return fauxAssistantMessage([fauxToolCall(name, args)], { stopReason: "toolUse" });
  };

  if ((lower.includes("新建") || lower.includes("创建") || lower.includes("安排") || lower.includes("create")) && (lower.includes("日程") || lower.includes("会议") || lower.includes("event"))) {
    const { startAt, endAt, title } = defaultStartTime(userText);
    return assistantTool("wps_calendar_event_create", { title, start_at: startAt, end_at: endAt });
  }
  if (lower.includes("邮件") || lower.includes("mail") || lower.includes("收件箱")) {
    return assistantTool("wps_mail_message_list", { folder: "inbox", limit: 10 });
  }
  if (lower.includes("智能文档") || lower.includes("airpage") || lower.includes("页面")) {
    const query = userText.replace(/搜索|查找|查一下|智能文档|airpage/gi, "").trim();
    return assistantTool("wps_airpage_search", { query });
  }
  if (lower.includes("云文档") || lower.includes("文档") || lower.includes("文件") || lower.includes("drive")) {
    const query = userText.replace(/帮我|查一下|查找|搜索|云文档|文档|文件/g, "").trim();
    return assistantTool("wps_drive_file_list", { query });
  }
  if (lower.includes("发送消息") || lower.includes("发消息") || lower.includes("通知") || lower.includes("im")) {
    const text = userText.replace(/帮我|发送消息|发消息|通知/g, "").trim() || "来自企业协作 Agent 的通知";
    return assistantTool("wps_im_message_send", { chat_id: "demo_chat", text });
  }
  if (lower.includes("日历") || lower.includes("日程") || lower.includes("calendar") || lower.includes("今天") || lower.includes("安排") || lower.includes("会议")) {
    return assistantTool("wps_calendar_list", { range: lower.includes("今天") ? "today" : "all" });
  }
  return fauxAssistantMessage(
    "我目前可以帮你查询日历、云文档、邮件、智能文档，或创建日程/发送消息（写操作需要审批）。请告诉我具体要找什么。",
    { stopReason: "stop" },
  );
}

function createAgentTools(input: {
  runId: string;
  userId: string | null;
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
      const record = recordToolStart({
        runId: input.runId,
        toolName: def.name,
        toolCallId,
        args,
        identityType: def.identity,
        status: "EXECUTING",
      });
      updateRunFields(input.runId, { checkpoint_step: nextStepSeq(input.runId) });
      updateToolExecution(record.toolExecutionId, "EXECUTING");
      addRunEvent(input.runId, "tool_execution_start", { tool: def.name, tool_call_id: toolCallId, args });
      const result = executeMockTool(def.name, args, {
        runId: input.runId,
        userId: input.userId,
        identity: def.identity,
        traceId: input.traceId,
      });
      updateToolExecution(record.toolExecutionId, result.ok ? "SUCCEEDED" : "FAILED", result);
      finishStep(record.stepId, result.ok ? "SUCCEEDED" : "FAILED", result.data, result.errorCode);
      addRunEvent(input.runId, "tool_execution_end", {
        tool: def.name,
        tool_call_id: toolCallId,
        status: result.ok ? "SUCCEEDED" : "FAILED",
        summary: result.summary,
        data: result.data,
      });
      audit({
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
  release: ReleaseConfig;
  traceId: string;
  initialMessages?: AgentMessage[];
}): { agent: Agent; state: { finalText: string; error?: string }; flag: { paused: boolean } } {
  const faux = fauxProvider({
    models: [{ id: "pi-demo", name: "Pi Demo Model", contextWindow: 128000, maxTokens: 4096 }],
  });
  const model = faux.getModel();
  const allowed = allowedToolDefs(input.release);
  const tools = createAgentTools({ runId: input.runId, userId: input.userId, release: input.release, allowed, traceId: input.traceId });
  const state: { finalText: string; error?: string } = { finalText: "" };
  const responseFactory: FauxResponseFactory = (context: TranscriptContext) => chooseToolResponse(context, allowed);
  faux.setResponses(Array.from({ length: 12 }, () => responseFactory));
  const flag: { paused: boolean } = { paused: false };

  const agent = new Agent({
    initialState: {
      systemPrompt: buildSystemPrompt(input.release),
      model,
      tools,
      ...(input.initialMessages ? { messages: input.initialMessages } : {}),
    },
    streamFn: (model, context, options) => faux.provider.streamSimple(model, context, options),
    beforeToolCall: async (context: BeforeToolCallContext) => {
      const def = getToolDef(context.toolCall.name);
      if (!def || !isToolAllowed(def, allowed)) {
        addRunEvent(input.runId, "policy_denied", { tool: context.toolCall.name, reason: "TOOL_NOT_ALLOWED" });
        return { block: true, reason: "当前 Agent 工具策略未允许该工具", terminate: true };
      }
      if ((def.risk === "write" || def.risk === "high-risk") && !featureSwitch("write_tools_enabled")) {
        addRunEvent(input.runId, "policy_denied", { tool: def.name, reason: "WRITE_TOOLS_DISABLED" });
        return { block: true, reason: "写工具已被运营人员暂停", terminate: true };
      }
      if (def.risk === "write" || def.risk === "high-risk") {
        const args = asArgs(context.args);
        const record = recordToolStart({
          runId: input.runId,
          toolName: def.name,
          toolCallId: context.toolCall.id,
          args,
          identityType: def.identity,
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
        };
        run(
          `INSERT INTO approvals
            (id, run_id, step_id, tool_execution_id, status, risk_level, tool_name, parameter_summary, parameter_hash, requested_by, expires_at, created_at, pending_state)
           VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?)`,
          approvalId, input.runId, record.stepId, record.toolExecutionId, def.risk, def.name,
          parameterSummary, record.hash, input.userId ?? "u_unknown",
          new Date(Date.now() + 30 * 60 * 1000).toISOString(), now(), json(pending),
        );
        updateRunFields(input.runId, { status: "WAITING_APPROVAL", pending_state: json(pending), lease_owner: null, lease_expires_at: null });
        flag.paused = true;
        addRunEvent(input.runId, "approval_requested", {
          approval_id: approvalId,
          tool: def.name,
          risk: def.risk,
          args,
          parameter_hash: record.hash,
        });
        enqueueOutbox({
          topic: "wps.outbound.commands",
          eventType: "outbound.approval_card",
          key: input.runId,
          payload: {
            command_id: newId("cmd"),
            run_id: input.runId,
            conversation_id: getConversationIdForRun(input.runId),
            kind: "approval_card",
            content: JSON.stringify({ approval_id: approvalId, tool: def.name, args }),
          },
        });
        audit({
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
        addRunEvent(input.runId, "assistant_message", { text });
      }
    }
  });

  activeRuns.set(input.runId, { abort: () => agent.abort(), pausedForApproval: flag.paused });
  return { agent, state, flag };
}

function getConversationIdForRun(runId: string): string {
  return asString(get<{ conversation_id: string }>("SELECT conversation_id FROM runs WHERE id = ?", runId)?.conversation_id);
}

function getLastInboundMessage(conversationId: string): Row | undefined {
  return get<Row>(
    "SELECT * FROM messages WHERE conversation_id = ? AND direction = 'inbound' ORDER BY created_at DESC LIMIT 1",
    conversationId,
  );
}

function enqueueAssistantMessage(runId: string, conversationId: string, text: string): void {
  const conv = getConversation(conversationId);
  enqueueOutbox({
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

function finalizeSuccess(runId: string, conversationId: string, text: string): void {
  updateRunFields(runId, {
    status: "SUCCEEDED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: null,
    error_message: null,
    pending_state: null,
  });
  const finalText = text || "任务已完成。";
  addRunEvent(runId, "state", { status: "SUCCEEDED", message: "运行完成" });
  enqueueAssistantMessage(runId, conversationId, finalText);
  audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.complete",
    resourceType: "run",
    resourceId: runId,
    traceId: getRun(runId).trace_id,
    detail: { status: "SUCCEEDED" },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  drainPendingInputs(conversationId);
}

function finalizeFailure(runId: string, conversationId: string, code: string, message: string): void {
  updateRunFields(runId, {
    status: "FAILED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: code,
    error_message: message,
    pending_state: null,
  });
  addRunEvent(runId, "state", { status: "FAILED", message });
  enqueueAssistantMessage(runId, conversationId, `处理失败：${message}`);
  audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.failed",
    resourceType: "run",
    resourceId: runId,
    traceId: getRun(runId).trace_id,
    detail: { error_code: code, message },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  drainPendingInputs(conversationId);
}

function cancelFinalize(runId: string, conversationId: string): void {
  updateRunFields(runId, {
    status: "CANCELLED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: "CANCELLED",
    error_message: "用户取消",
    pending_state: null,
  });
  addRunEvent(runId, "state", { status: "CANCELLED", message: "用户取消运行" });
  audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.cancelled",
    resourceType: "run",
    resourceId: runId,
    traceId: getRun(runId).trace_id,
    detail: { reason: "cancelled" },
  });
  activeRuns.delete(runId);
  emitRuntimeChanged();
  drainPendingInputs(conversationId);
}

function isFinalStatus(status: string): boolean {
  return ["SUCCEEDED", "FAILED", "CANCELLED", "TIMED_OUT"].includes(status);
}

async function executeRun(runId: string): Promise<void> {
  if (activeRuns.has(runId)) return;
  const runRow = getRun(runId);
  if (runRow.status !== "QUEUED") return;
  const conversation = getConversation(runRow.conversation_id);
  const lastMessage = getLastInboundMessage(runRow.conversation_id);
  if (!lastMessage) {
    finalizeFailure(runId, runRow.conversation_id, "NO_INPUT", "没有找到用户消息");
    return;
  }
  updateRunFields(runId, {
    status: "RUNNING",
    started_at: now(),
    lease_owner: "worker-local",
    lease_epoch: Number(runRow.lease_epoch ?? 0) + 1,
    lease_expires_at: new Date(Date.now() + 45_000).toISOString(),
    error_code: null,
    error_message: null,
  });
  addRunEvent(runId, "state", { status: "RUNNING", message: "开始运行" });
  emitRuntimeChanged();

  let release: ReleaseConfig;
  try {
    release = loadReleaseConfig(runRow.config_release_id);
  } catch (error) {
    finalizeFailure(runId, runRow.conversation_id, "RELEASE_INVALID", error instanceof Error ? error.message : String(error));
    return;
  }

  const userId = typeof conversation.user_id === "string" ? conversation.user_id : null;
  const { agent, state, flag } = createAgent({
    runId,
    userId,
    release,
    traceId: runRow.trace_id,
  });
  addRunEvent(runId, "config", {
    release_id: release.releaseId,
    release_no: release.releaseNo,
    agent_version: `v${release.agentVersion.version}`,
    tools: allowedToolDefs(release).map((tool) => tool.name),
    skills: release.skills.map((skill) => `${skill.name}@${skill.version}`),
  });

  try {
    await agent.prompt(typeof lastMessage.content === "string" ? lastMessage.content : "请处理用户请求");
    if (flag.paused) {
      activeRuns.delete(runId);
      emitRuntimeChanged();
      return;
    }
    if (runRow.cancel_requested_at || getRun(runId).cancel_requested_at) {
      cancelFinalize(runId, runRow.conversation_id);
      return;
    }
    const errorMessage = agent.state.errorMessage;
    if (errorMessage) {
      finalizeFailure(runId, runRow.conversation_id, "AGENT_ERROR", errorMessage);
      return;
    }
    finalizeSuccess(runId, runRow.conversation_id, state.finalText);
  } catch (error) {
    if (getRun(runId).cancel_requested_at) {
      cancelFinalize(runId, runRow.conversation_id);
      return;
    }
    finalizeFailure(runId, runRow.conversation_id, "AGENT_EXCEPTION", error instanceof Error ? error.message : String(error));
  }
}

async function resumeApprovedRun(approvalId: string): Promise<void> {
  const approval = get<Row>("SELECT * FROM approvals WHERE id = ?", approvalId);
  if (!approval || approval.status !== "APPROVED") return;
  const runId = asString(approval.run_id);
  const runRow = getRun(runId);
  if (runRow.status !== "WAITING_APPROVAL") return;
  if (activeRuns.has(runId)) return;
  const pending = parsePendingState(approval.pending_state ?? runRow.pending_state);
  if (!pending) {
    finalizeFailure(runId, runRow.conversation_id, "PENDING_STATE_MISSING", "审批挂起状态缺失");
    return;
  }
  if (!featureSwitch("write_tools_enabled")) {
    updateToolExecution(pending.toolExecutionId, "FAILED");
    finishStep(pending.stepId, "FAILED", { error: "WRITE_TOOLS_DISABLED" }, "WRITE_TOOLS_DISABLED");
    finalizeFailure(runId, runRow.conversation_id, "WRITE_TOOLS_DISABLED", "写工具已被运营人员暂停");
    return;
  }
  const conversation = getConversation(runRow.conversation_id);
  const userId = typeof conversation.user_id === "string" ? conversation.user_id : null;
  const def = getToolDef(pending.toolName);
  if (!def) {
    finalizeFailure(runId, runRow.conversation_id, "TOOL_NOT_FOUND", `工具 ${pending.toolName} 不存在`);
    return;
  }
  updateRunFields(runId, {
    status: "RUNNING",
    lease_owner: "worker-local",
    lease_epoch: Number(runRow.lease_epoch ?? 0) + 1,
    lease_expires_at: new Date(Date.now() + 45_000).toISOString(),
    pending_state: null,
  });
  addRunEvent(runId, "state", { status: "RUNNING", message: "审批通过，恢复执行" });
  emitRuntimeChanged();
  updateToolExecution(pending.toolExecutionId, "EXECUTING");
  const result = executeMockTool(pending.toolName, pending.args, {
    runId,
    userId,
    identity: def.identity,
    traceId: runRow.trace_id,
  });
  updateToolExecution(pending.toolExecutionId, result.ok ? "SUCCEEDED" : "FAILED", result);
  finishStep(pending.stepId, result.ok ? "SUCCEEDED" : "FAILED", result.data, result.errorCode);
  addRunEvent(runId, "tool_execution_end", {
    tool: pending.toolName,
    tool_call_id: pending.toolCallId,
    status: result.ok ? "SUCCEEDED" : "FAILED",
    summary: result.summary,
    data: result.data,
  });
  audit({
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
    release = loadReleaseConfig(runRow.config_release_id);
  } catch (error) {
    finalizeFailure(runId, runRow.conversation_id, "RELEASE_INVALID", error instanceof Error ? error.message : String(error));
    return;
  }
  const { agent, state } = createAgent({
    runId,
    userId,
    release,
    traceId: runRow.trace_id,
    initialMessages: messages,
  });
  try {
    await agent.continue();
    if (getRun(runId).cancel_requested_at) {
      cancelFinalize(runId, runRow.conversation_id);
      return;
    }
    if (agent.state.errorMessage) {
      finalizeFailure(runId, runRow.conversation_id, "AGENT_ERROR", agent.state.errorMessage);
      return;
    }
    finalizeSuccess(runId, runRow.conversation_id, state.finalText || result.summary);
  } catch (error) {
    finalizeFailure(runId, runRow.conversation_id, "AGENT_EXCEPTION", error instanceof Error ? error.message : String(error));
  }
}

function markApprovalRejected(approval: Row, actorId: string, reason: string): void {
  const runId = asString(approval.run_id);
  const runRow = getRun(runId);
  const pending = parsePendingState(approval.pending_state ?? runRow.pending_state);
  run("UPDATE approvals SET status = 'REJECTED', decided_by = ?, decided_at = ?, reason = ? WHERE id = ?", actorId, now(), reason, asString(approval.id));
  if (pending) {
    updateToolExecution(pending.toolExecutionId, "FAILED");
    finishStep(pending.stepId, "CANCELLED", { rejected: true }, "APPROVAL_REJECTED");
  }
  updateRunFields(runId, {
    status: "CANCELLED",
    finished_at: now(),
    lease_owner: null,
    lease_expires_at: null,
    error_code: "APPROVAL_REJECTED",
    error_message: reason || "审批被拒绝",
    pending_state: null,
  });
  addRunEvent(runId, "approval_rejected", { approval_id: approval.id, reason });
  addRunEvent(runId, "state", { status: "CANCELLED", message: "审批被拒绝" });
  enqueueAssistantMessage(runId, runRow.conversation_id, `审批未通过，操作已取消。${reason ? `原因：${reason}` : ""}`);
  audit({
    actorType: "console",
    actorId,
    action: "approval.reject",
    resourceType: "approval",
    resourceId: asString(approval.id),
    traceId: runRow.trace_id,
    detail: { reason },
  });
  emitRuntimeChanged();
  drainPendingInputs(runRow.conversation_id);
}

export function decideApproval(input: {
  approvalId: string;
  decision: "approve" | "reject";
  actorId: string;
  reason?: string;
  parameterHash?: string;
}): Row {
  const approval = get<Row>("SELECT * FROM approvals WHERE id = ?", input.approvalId);
  if (!approval) throw apiError(404, "APPROVAL_NOT_FOUND", "审批不存在");
  if (approval.status !== "PENDING") {
    throw apiError(409, "APPROVAL_ALREADY_DECIDED", `审批已处理：${asString(approval.status)}`);
  }
  if (asString(approval.expires_at) <= now()) {
    run("UPDATE approvals SET status = 'EXPIRED', decided_at = ? WHERE id = ?", now(), input.approvalId);
    const runId = asString(approval.run_id);
    const runRow = getRun(runId);
    updateRunFields(runId, { status: "FAILED", finished_at: now(), error_code: "APPROVAL_EXPIRED", error_message: "审批已过期", pending_state: null });
    addRunEvent(runId, "state", { status: "FAILED", message: "审批已过期" });
    emitRuntimeChanged();
    throw apiError(409, "APPROVAL_EXPIRED", "审批已过期，无法再处理", { run_id: runRow.id });
  }
  if (input.parameterHash && input.parameterHash !== asString(approval.parameter_hash)) {
    throw apiError(409, "PARAMETER_HASH_MISMATCH", "参数哈希与审批记录不一致");
  }
  if (input.decision === "reject") {
    markApprovalRejected(approval, input.actorId, input.reason ?? "");
    return get<Row>("SELECT * FROM approvals WHERE id = ?", input.approvalId) ?? {};
  }
  const result = run(
    "UPDATE approvals SET status = 'APPROVED', decided_by = ?, decided_at = ?, reason = ? WHERE id = ? AND status = 'PENDING'",
    input.actorId, now(), input.reason ?? "", input.approvalId,
  );
  if (Number(result.changes) === 0) {
    throw apiError(409, "APPROVAL_ALREADY_DECIDED", "审批已被其他操作处理");
  }
  const updated = get<Row>("SELECT * FROM approvals WHERE id = ?", input.approvalId);
  if (!updated) throw apiError(500, "APPROVAL_MISSING", "审批记录不存在");
  const runRow = getRun(asString(updated.run_id));
  addRunEvent(runRow.id, "approval_approved", { approval_id: input.approvalId, reason: input.reason ?? "" });
  audit({
    actorType: "console",
    actorId: input.actorId,
    action: "approval.approve",
    resourceType: "approval",
    resourceId: input.approvalId,
    traceId: runRow.trace_id,
    detail: { reason: input.reason ?? "" },
  });
  enqueueOutbox({
    topic: "agent.run.control",
    eventType: "agent.run.approval_resolved",
    key: runRow.id,
    payload: { run_id: runRow.id, action: "approval_resume", approval_id: input.approvalId },
  });
  emitRuntimeChanged();
  return updated;
}

export function expireApprovals(): void {
  const expired = all<Row>("SELECT * FROM approvals WHERE status = 'PENDING' AND expires_at <= ?", now());
  for (const approval of expired) {
    run("UPDATE approvals SET status = 'EXPIRED', decided_at = ? WHERE id = ?", now(), asString(approval.id));
    const runId = asString(approval.run_id);
    const runRow = get<Row>("SELECT * FROM runs WHERE id = ?", runId);
    if (runRow && !isFinalStatus(asString(runRow.status))) {
      updateRunFields(runId, { status: "FAILED", finished_at: now(), error_code: "APPROVAL_EXPIRED", error_message: "审批超时", pending_state: null });
      addRunEvent(runId, "state", { status: "FAILED", message: "审批超时" });
    }
    audit({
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

export function cancelRun(runId: string, actorId: string, reason = "用户取消"): RunRow {
  const runRow = getRun(runId);
  if (isFinalStatus(runRow.status)) throw apiError(409, "RUN_ALREADY_FINISHED", "运行已结束，无法取消");
  updateRunFields(runId, { cancel_requested_at: now() });
  const active = activeRuns.get(runId);
  if (active) {
    active.abort();
    return getRun(runId);
  }
  if (runRow.status === "WAITING_APPROVAL") {
    const pendingApproval = get<Row>("SELECT * FROM approvals WHERE run_id = ? AND status = 'PENDING'", runId);
    if (pendingApproval) {
      run("UPDATE approvals SET status = 'EXPIRED', decided_at = ?, reason = ? WHERE id = ?", now(), reason, asString(pendingApproval.id));
    }
  }
  cancelFinalize(runId, runRow.conversation_id);
  audit({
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

export function retryRun(runId: string, actorId: string): RunRow {
  const runRow = getRun(runId);
  if (!["FAILED", "CANCELLED", "TIMED_OUT"].includes(runRow.status)) {
    throw apiError(409, "RUN_NOT_RETRYABLE", "只有失败或取消的运行可以重试");
  }
  const conversation = getConversation(runRow.conversation_id);
  const lastMessage = getLastInboundMessage(runRow.conversation_id);
  if (!lastMessage) throw apiError(409, "NO_INPUT", "没有可重试的用户消息");
  const newRun = createRun({
    conversation,
    userText: asString(lastMessage.content),
    idempotencyKey: `retry:${runId}:${randomUUID()}`,
    priority: "normal",
  });
  audit({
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

function findActiveRun(conversationId: string): Row | undefined {
  return get<Row>(
    "SELECT * FROM runs WHERE conversation_id = ? AND status IN ('QUEUED','RUNNING','WAITING_APPROVAL','WAITING_INPUT') LIMIT 1",
    conversationId,
  );
}

function createRun(input: {
  conversation: Row;
  userText: string;
  idempotencyKey: string;
  priority?: string;
}): RunRow {
  const conversationId = asString(input.conversation.id);
  const conversationKey = asString(input.conversation.conversation_key);
  const releaseId = selectReleaseForConversation(conversationKey);
  const release = loadReleaseConfig(releaseId);
  const id = newId("run");
  const traceId = newId("trace");
  const createdAt = now();
  run(
    `INSERT INTO runs (id, conversation_id, agent_version_id, config_release_id, status, priority, trace_id, idempotency_key, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, ?)`,
    id, conversationId, release.agentVersion.id, releaseId, input.priority ?? "normal", traceId, input.idempotencyKey, createdAt, createdAt,
  );
  addRunEvent(id, "state", { status: "QUEUED", message: "任务已创建" });
  audit({
    actorType: "system",
    actorId: "agent-worker",
    action: "run.create",
    resourceType: "run",
    resourceId: id,
    traceId,
    detail: { conversation_id: conversationId, release_id: releaseId, user_text: input.userText.slice(0, 120) },
  });
  enqueueOutbox({
    topic: "agent.run.requested",
    eventType: "agent.run.requested",
    key: `${env.appId}:${conversationKey}`,
    payload: { run_id: id },
  });
  emitRuntimeChanged();
  return getRun(id);
}

function drainPendingInputs(conversationId: string): void {
  const active = findActiveRun(conversationId);
  if (active) return;
  const pending = get<Row>(
    "SELECT * FROM run_inputs WHERE conversation_id = ? AND status = 'PENDING' ORDER BY created_at ASC LIMIT 1",
    conversationId,
  );
  if (!pending) return;
  const message = pending.message_id ? get<Row>("SELECT * FROM messages WHERE id = ?", asString(pending.message_id)) : undefined;
  run("UPDATE run_inputs SET status = 'CONSUMED', consumed_at = ? WHERE id = ?", now(), asString(pending.id));
  if (!message) return;
  const conversation = getConversation(conversationId);
  createRun({
    conversation,
    userText: asString(message.content),
    idempotencyKey: `input:${asString(pending.id)}`,
  });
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
    approval_id?: string;
    decision?: string;
    reason?: string;
    parameter_hash?: string;
  };
  occurred_at?: string;
}

function normalizeEvent(raw: unknown): NormalizedEventInput {
  return asObject(raw) as NormalizedEventInput;
}

function handleMessageEvent(event: NormalizedEventInput, eventId: string): string | null {
  const appId = asString(event.app_id, env.appId);
  const botId = asString(event.bot_id, "bot_demo_assistant");
  const actorUserId = asString(event.actor?.user_id, "u_demo");
  const contentText = asString(event.content?.text).trim();
  if (!contentText) return null;
  const chatType = asString(event.conversation?.chat_type, "single");
  const chatId = asString(event.conversation?.chat_id, `chat_${actorUserId}`);
  const threadId = asString(event.conversation?.thread_id);
  const scope = chatType === "group" && threadId ? `group:${threadId}` : chatType === "group" ? "group_user" : "single";
  const scopeUser = chatType === "group" && threadId ? `:shared:${threadId}` : `:${actorUserId}`;
  const conversationKey = `${appId}:${botId}:${chatId}${scopeUser}`;
  const nowIso = now();
  let conversation = get<Row>("SELECT * FROM conversations WHERE conversation_key = ?", conversationKey);
  if (!conversation) {
    const conversationId = newId("conv");
    run(
      `INSERT INTO conversations (id, app_id, bot_id, chat_id, chat_type, user_id, scope, conversation_key, title, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      conversationId, appId, botId, chatId, chatType, actorUserId, scope, conversationKey, contentText.slice(0, 40), nowIso, nowIso,
    );
    conversation = get<Row>("SELECT * FROM conversations WHERE id = ?", conversationId);
  } else {
    run("UPDATE conversations SET updated_at = ?, title = CASE WHEN title = '' THEN ? ELSE title END WHERE id = ?", nowIso, contentText.slice(0, 40), asString(conversation.id));
  }
  if (!conversation) return null;
  const conversationId = asString(conversation.id);
  const messageId = newId("msg");
  run(
    `INSERT INTO messages (id, app_id, conversation_id, direction, wps_message_id, sender_user_id, content, summary, content_hash, created_at)
     VALUES (?, ?, ?, 'inbound', ?, ?, ?, ?, ?, ?)`,
    messageId, appId, conversationId, event.external_message_id ?? eventId, actorUserId, contentText, contentText.slice(0, 120), sha256(contentText), nowIso,
  );
  const active = findActiveRun(conversationId);
  if (active) {
    const kind = active.status === "RUNNING" ? "steer" : "follow_up";
    run(
      "INSERT INTO run_inputs (id, conversation_id, run_id, message_id, kind, status, created_at) VALUES (?, ?, ?, ?, ?, 'PENDING', ?)",
      newId("input"), conversationId, asString(active.id), messageId, kind, nowIso,
    );
    enqueueOutbox({
      topic: "agent.run.control",
      eventType: `agent.run.${kind}`,
      key: asString(active.id),
      payload: { run_id: asString(active.id), action: kind, message_id: messageId },
    });
    return asString(active.id);
  }
  const created = createRun({
    conversation,
    userText: contentText,
    idempotencyKey: `inbound:${eventId}`,
  });
  return created.id;
}

function handleNormalizedEvent(payload: Record<string, unknown>): void {
  const eventId = asString(payload.inbound_event_id) || asString(payload.event_id);
  if (!eventId) return;
  if (!markProcessed("dispatcher", eventId)) return;
  const event = normalizeEvent(payload.normalized ?? payload);
  const type = asString(event.type, "message.user");
  const appId = asString(event.app_id, env.appId);
  const externalId = asString(event.external_message_id) || eventId;
  const conversation = event.conversation ?? {};
  const actor = event.actor ?? {};
  run(
    "UPDATE inbound_events SET status = 'PROCESSED' WHERE app_id = ? AND external_event_id = ?",
    appId, externalId,
  );
  if (type === "message.user" || type === "message" || type === "bot.message") {
    handleMessageEvent(event, eventId);
    return;
  }
  if (type === "card.action") {
    const approvalId = asString(event.content?.approval_id);
    const decision = asString(event.content?.decision);
    if (approvalId && (decision === "approve" || decision === "reject")) {
      const wpsUser = get<Row>("SELECT * FROM users WHERE wps_user_id = ?", asString(actor.user_id));
      if (!wpsUser) {
        audit({
          actorType: "wps",
          actorId: asString(actor.user_id, "unknown"),
          action: "approval.decision.denied",
          resourceType: "approval",
          resourceId: approvalId,
          detail: { reason: "unmapped_wps_user" },
        });
        return;
      }
      const role = asString(wpsUser.role);
      const canDecide = ["platform_admin", "app_admin", "ops"].includes(role);
      if (!canDecide) {
        audit({
          actorType: "wps",
          actorId: asString(actor.user_id),
          action: "approval.decision.denied",
          resourceType: "approval",
          resourceId: approvalId,
          detail: { reason: "role_not_allowed", role },
        });
        return;
      }
      try {
        decideApproval({
          approvalId,
          decision,
          actorId: asString(wpsUser.id),
          reason: asString(event.content?.reason),
          parameterHash: asString(event.content?.parameter_hash) || undefined,
        });
      } catch (error) {
        audit({
          actorType: "wps",
          actorId: asString(wpsUser.id),
          action: "approval.decision.failed",
          resourceType: "approval",
          resourceId: approvalId,
          detail: { message: error instanceof Error ? error.message : String(error) },
        });
      }
    }
    return;
  }
  audit({
    actorType: "system",
    actorId: "wps-ingress",
    action: "event.received",
    resourceType: "event",
    resourceId: eventId,
    detail: { type, conversation: asString(conversation.chat_id) },
  });
}

export function ingestInboundEvent(input: {
  appId?: string;
  botId?: string;
  source: string;
  externalEventId?: string;
  type: string;
  normalized: Record<string, unknown>;
  rawPayload?: string;
}): { inboundId: string; duplicate: boolean; eventId: string } {
  const appId = input.appId ?? env.appId;
  const externalEventId = input.externalEventId ?? newId("evt");
  const existing = get<Row>("SELECT * FROM inbound_events WHERE app_id = ? AND external_event_id = ?", appId, externalEventId);
  if (existing) return { inboundId: asString(existing.id), duplicate: true, eventId: externalEventId };
  const inboundId = newId("in");
  const normalized: Record<string, unknown> = {
    event_id: externalEventId,
    app_id: appId,
    bot_id: input.botId ?? "bot_demo_assistant",
    source: input.source,
    type: input.type,
    ...input.normalized,
  };
  transaction(() => {
    run(
      `INSERT INTO inbound_events (id, app_id, external_event_id, source, type, conversation_key, actor_user_id, normalized, raw_payload, status, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECEIVED', ?)`,
      inboundId, appId, externalEventId, input.source, input.type,
      asString(asObject(normalized.conversation).chat_id),
      asString(asObject(normalized.actor).user_id),
      json(normalized), input.rawPayload ?? null, now(),
    );
    enqueueOutbox({
      topic: "wps.inbound.normalized",
      eventType: "wps.inbound.normalized",
      key: `${appId}:${asString(asObject(normalized.conversation).chat_id)}`,
      payload: { inbound_event_id: inboundId, event_id: externalEventId, normalized },
    });
  });
  return { inboundId, duplicate: false, eventId: externalEventId };
}

export async function simulateMessage(input: { text: string; userId?: string; chatId?: string }): Promise<{ run_id: string | null; conversation_id: string | null; event_id: string }> {
  const userId = input.userId ?? "u_demo";
  const chatId = input.chatId ?? `chat_${userId}`;
  const event: Record<string, unknown> = {
    app_id: env.appId,
    bot_id: "bot_demo_assistant",
    source: "bot_callback",
    type: "message.user",
    external_message_id: newId("wpsmsg"),
    conversation: { chat_id: chatId, chat_type: "single" },
    actor: { user_id: userId, display_name: userId },
    content: { text: input.text },
    occurred_at: now(),
  };
  const ingested = ingestInboundEvent({
    source: "bot_callback",
    type: "message.user",
    externalEventId: event.external_message_id as string,
    normalized: event,
    rawPayload: JSON.stringify(event),
  });
  await kickOutbox();
  const conversationKey = `${env.appId}:bot_demo_assistant:${chatId}:${userId}`;
  const conv = get<Row>("SELECT * FROM conversations WHERE conversation_key = ?", conversationKey);
  const runRow = conv ? get<Row>("SELECT * FROM runs WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1", asString(conv.id)) : undefined;
  return { run_id: runRow ? asString(runRow.id) : null, conversation_id: conv ? asString(conv.id) : null, event_id: ingested.eventId };
}

function deliverOutbound(payload: Record<string, unknown>): void {
  const commandId = asString(payload.command_id) || newId("cmd");
  const conversationId = asString(payload.conversation_id);
  const conversation = get<Row>("SELECT * FROM conversations WHERE id = ?", conversationId);
  if (!conversation) throw new Error(`conversation not found for outbound command ${commandId}`);
  const appId = asString(payload.app_id) || asString(conversation.app_id);
  const botId = asString(payload.bot_id) || asString(conversation.bot_id);
  const content = asString(payload.content);
  const kind = asString(payload.kind, "message");
  const externalMessageId = newId("wps_out");
  run(
    `INSERT OR IGNORE INTO outbound_messages
      (id, command_id, app_id, bot_id, conversation_id, kind, content, status, external_message_id, attempts, created_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'SENT', ?, 1, ?, ?)`,
    newId("out"), commandId, appId, botId, conversationId, kind, content, externalMessageId, now(), now(),
  );
  if (kind === "message") {
    run(
      `INSERT INTO messages (id, app_id, conversation_id, direction, sender_user_id, content, summary, content_hash, created_at)
       VALUES (?, ?, ?, 'outbound', 'bot', ?, ?, ?, ?)`,
      newId("msg"), appId, conversationId, content, content.slice(0, 120), sha256(content), now(),
    );
  }
  emitRuntimeChanged();
}

function resumeApprovalFromOutbox(approvalId: string): void {
  void resumeApprovedRun(approvalId).catch((error) => {
    console.error("[runtime] resume approval failed", error);
  });
}

export function initRuntime(): void {
  registerOutboxHandler("wps.inbound.normalized", (_event, payload) => {
    const normalized = asObject(payload.normalized);
    handleNormalizedEvent({ ...normalized, inbound_event_id: payload.inbound_event_id, event_id: payload.event_id });
  });
  registerOutboxHandler("agent.run.requested", (_event, payload) => {
    const runId = asString(payload.run_id);
    if (runId) void executeRun(runId).catch((error) => console.error("[runtime] execute run failed", runId, error));
  });
  registerOutboxHandler("agent.run.control", (_event, payload) => {
    const action = asString(payload.action);
    const runId = asString(payload.run_id);
    if (action === "approval_resume") {
      resumeApprovalFromOutbox(asString(payload.approval_id));
      return;
    }
    if (action === "cancel" && runId) {
      const runRow = get<Row>("SELECT * FROM runs WHERE id = ?", runId);
      if (runRow && !isFinalStatus(asString(runRow.status))) {
        const active = activeRuns.get(runId);
        if (active) active.abort();
      }
      return;
    }
    if (action === "steer" || action === "follow_up") {
      addRunEvent(runId, "input_queued", { kind: action, message_id: payload.message_id });
      return;
    }
  });
  registerOutboxHandler("wps.outbound.commands", (_event, payload) => {
    deliverOutbound(payload);
  });
  registerOutboxHandler("platform.config.changed", (_event, payload) => {
    emitSse("config", "config.changed", payload);
    emitRuntimeChanged();
  });
  setInterval(() => expireApprovals(), 30_000).unref?.();
}

type TestStep = {
  type: string;
  tool?: string;
  status: string;
  message?: string;
};

function loadVersionReleaseConfig(agentVersionId: string): ReleaseConfig {
  const agentVersion = get<AgentVersionRow>("SELECT * FROM agent_versions WHERE id = ?", agentVersionId);
  if (!agentVersion) throw apiError(404, "AGENT_VERSION_NOT_FOUND", "Agent 版本不存在");
  const policyRow = get<Row>("SELECT * FROM tool_policies WHERE id = ?", agentVersion.tool_policy_id);
  const routeRow = get<Row>("SELECT * FROM model_routes WHERE id = ?", agentVersion.model_route_id);
  const skillIds = all<{ skill_package_id: string }>("SELECT skill_package_id FROM agent_version_skills WHERE agent_version_id = ?", agentVersionId).map((row) => row.skill_package_id);
  const pluginIds = all<{ plugin_id: string }>("SELECT plugin_id FROM agent_version_plugins WHERE agent_version_id = ?", agentVersionId).map((row) => row.plugin_id);
  const mcpIds = all<{ mcp_server_id: string }>("SELECT mcp_server_id FROM agent_version_mcp WHERE agent_version_id = ?", agentVersionId).map((row) => row.mcp_server_id);
  const skills = skillIds
    .map((id) => get<Row>("SELECT id, name, version, description FROM skill_packages WHERE id = ?", id))
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({ id: asString(row.id), name: asString(row.name), version: asString(row.version), description: asString(row.description) }));
  const plugins = pluginIds
    .map((id) => get<Row>("SELECT id, name, version, trust_level FROM pi_plugins WHERE id = ?", id))
    .filter((row): row is Row => Boolean(row))
    .map((row) => ({ id: asString(row.id), name: asString(row.name), version: asString(row.version), trust_level: asString(row.trust_level) }));
  const mcpServers = mcpIds
    .map((id) => get<Row>("SELECT id, name, status, tools_snapshot, domains FROM mcp_servers WHERE id = ?", id))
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
  const release = loadVersionReleaseConfig(input.agentVersionId);
  const allowed = allowedToolDefs(release);
  const faux = fauxProvider({ models: [{ id: "pi-demo", name: "Pi Demo Model", contextWindow: 128000, maxTokens: 4096 }] });
  const model = faux.getModel();
  const steps: TestStep[] = [];
  const policy: string[] = [];
  const testTools: AgentTool[] = allowed.map((def) => ({
    name: def.name,
    label: def.label,
    description: def.description,
    parameters: def.parameters,
    execute: async (_toolCallId, params) => {
      const args = asArgs(params);
      const result = executeMockTool(def.name, args, { userId: input.userId ?? "u_demo", identity: def.identity, traceId: "test" });
      steps.push({ type: "tool", tool: def.name, status: result.ok ? "SUCCEEDED" : "FAILED", message: result.summary });
      return {
        content: [{ type: "text", text: result.ok ? JSON.stringify(result.data) : JSON.stringify({ error: result.errorCode, message: result.summary }) }],
        details: result.data,
        isError: !result.ok,
      };
    },
  }));
  const factory: FauxResponseFactory = (context: TranscriptContext) => chooseToolResponse(context, allowed);
  faux.setResponses(Array.from({ length: 8 }, () => factory));
  let finalText = "";
  let blockedWrite = false;
  const agent = new Agent({
    initialState: { systemPrompt: buildSystemPrompt(release), model, tools: testTools },
    streamFn: (model, context, options) => faux.provider.streamSimple(model, context, options),
    beforeToolCall: async (context: BeforeToolCallContext) => {
      const def = getToolDef(context.toolCall.name);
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

export function buildRunDetail(runId: string): Record<string, unknown> | null {
  const runRow = get<Row>("SELECT * FROM runs WHERE id = ?", runId);
  if (!runRow) return null;
  const conversation = get<Row>("SELECT * FROM conversations WHERE id = ?", asString(runRow.conversation_id));
  const steps = all<Row>("SELECT * FROM run_steps WHERE run_id = ? ORDER BY seq ASC", runId);
  const events = all<Row>("SELECT * FROM run_events WHERE run_id = ? ORDER BY seq ASC", runId);
  const toolExecutions = all<Row>("SELECT * FROM tool_executions WHERE run_id = ? ORDER BY started_at ASC", runId);
  const approvals = all<Row>("SELECT * FROM approvals WHERE run_id = ? ORDER BY created_at DESC", runId);
  const release = get<Row>("SELECT id, release_no, status, agent_version_id FROM config_releases WHERE id = ?", asString(runRow.config_release_id));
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
      title: conversation.title,
    } : null,
    steps: steps.map((step) => ({ ...step, input_summary: parseJson(step.input_summary, null), result_summary: parseJson(step.result_summary, null) })),
    events: events.map((event) => ({ ...event, payload: parseJson(event.payload, {}) })),
    tool_executions: toolExecutions,
    approvals: approvals.map((approval) => ({ ...approval, parameter_summary: parseJson(approval.parameter_summary, {}) })),
  };
}
