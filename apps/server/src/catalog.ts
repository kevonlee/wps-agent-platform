import { createHash } from "node:crypto";
import type { ToolDefinition, ToolRisk } from "@wps-agent/contracts";
import { CLI_ALIAS_TOOLS, CLI_TOOL_ALIASES, callCliMcpTool, getCliAppAccessToken, listCliCatalogTools } from "./mcp-cli.js";
import { resolveCliAuthForWpsApp } from "./app-service.js";
import { cacheGetJson, cacheSetJson } from "./redis.js";
import { SKILL_RUN_TOOL_DEFINITION, SKILL_RUN_TOOL_NAME } from "./skills.js";

export type ToolArgs = Record<string, unknown>;
export type AuthMode = "app" | "delegated";

export interface ToolContext {
  runId?: string;
  userId?: string | null;
  identity: "app" | "delegated";
  appId?: string;
  traceId?: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  data: unknown;
  summary: string;
  errorCode?: string;
}

export interface PlatformToolDefinition extends ToolDefinition {
  cli_name?: string;
  auth_modes?: AuthMode[];
  cli_id?: string;
}

export const WPS_DOMAINS = ["calendar", "im", "user", "mail", "drive", "dbsheet", "meeting", "airpage", "airsheet"] as const;

export const DEFAULT_MCP_SERVERS: Array<{ id: string; name: string; domains: string[] }> = [
  { id: "mcp_calendar", name: "wps365-calendar", domains: ["calendar"] },
  { id: "mcp_drive", name: "wps365-drive", domains: ["drive"] },
  { id: "mcp_im", name: "wps365-im", domains: ["im"] },
  { id: "mcp_mail", name: "wps365-mail", domains: ["mail"] },
  { id: "mcp_user", name: "wps365-user", domains: ["user"] },
  { id: "mcp_dbsheet", name: "wps365-dbsheet", domains: ["dbsheet"] },
  { id: "mcp_meeting", name: "wps365-meeting", domains: ["meeting"] },
  { id: "mcp_airpage", name: "wps365-airpage", domains: ["airpage"] },
  { id: "mcp_airsheet", name: "wps365-airsheet", domains: ["airsheet"] },
];

// Legacy mixed-domain service id -> all domain-specific service ids.
// Tool policies still gate actual availability; bindings alone grant no extra tools.
export const LEGACY_MCP_SPLIT: Record<string, string[]> = {
  mcp_core: DEFAULT_MCP_SERVERS.map((server) => server.id),
};

const APP_ONLY_CLI_TOOLS: Record<string, true> = {
  im_chat_create: true, im_chat_delete: true, im_chat_get: true, im_chat_member_list: true,
  im_chat_message_get: true, im_chat_message_list: true, im_chat_update: true,
  im_message_recall: true, im_message_send: true, im_p2p_chat_get: true,
  meeting_participant_remove: true, user_list: true,
};

const DELEGATED_ONLY_CLI_TOOLS: Record<string, true> = {
  im_unread_chat_count: true, mail_draft_create: true, mail_draft_send: true,
  mail_mailbox_folder_list: true, mail_mailbox_list: true, mail_mailbox_subfolder_list: true,
  mail_message_get: true, mail_message_list: true, mail_message_search: true,
  meeting_end: true, meeting_participant_invite: true, user_me: true, user_search: true,
};

function authModesForCliTool(cliName: string): AuthMode[] {
  if (APP_ONLY_CLI_TOOLS[cliName]) return ["app"];
  if (DELEGATED_ONLY_CLI_TOOLS[cliName]) return ["delegated"];
  return ["app", "delegated"];
}

function toolRiskForCliName(cliName: string): ToolRisk {
  if (/(^|_)(delete|send|recall|remove)(_|$)|(^|_)end(_|$)/.test(cliName)) return "high-risk";
  if (/(^|_)(create|update|add|rename|copy|move|open|close|subscribe|unsubscribe|respond|set_host|invite|import|reply)(_|$)/.test(cliName)) return "write";
  return "read";
}

function toolDomainForCli(cliName: string, cliId?: string): string {
  const fromId = (cliId ?? "").split(".")[0];
  if ((WPS_DOMAINS as readonly string[]).includes(fromId)) return fromId;
  const first = cliName.split("_")[0];
  return (WPS_DOMAINS as readonly string[]).includes(first) ? first : "other";
}

function cleanCliDescription(description: string | undefined): string {
  return (description ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("等价 CLI") && !line.startsWith("出错时可运行"))
    .join("\n")
    .slice(0, 800);
}

function sanitizeCliSchema(inputSchema: Record<string, unknown> | undefined): Record<string, unknown> {
  let schema: Record<string, unknown>;
  try {
    schema = JSON.parse(JSON.stringify(inputSchema ?? {})) as Record<string, unknown>;
  } catch {
    schema = {};
  }
  const properties = schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
    ? { ...(schema.properties as Record<string, unknown>) }
    : {};
  delete properties.token_type;
  schema.type = "object";
  schema.properties = properties;
  if (Array.isArray(schema.required)) {
    schema.required = schema.required.filter((key) => key !== "token_type");
  }
  return schema;
}

const FRIENDLY_TOOLS: ToolDefinition[] = [
  {
    name: "wps_calendar_list",
    label: "查询日历日程",
    description: "查询当前用户或应用的日历日程列表，可按日期范围过滤。",
    domain: "calendar",
    risk: "read",
    identity: "delegated",
    parameters: {
      type: "object",
      properties: {
        range: { type: "string", enum: ["today", "week", "all"], description: "today | week | all", default: "all" },
        calendar_id: { type: "string", description: "日历 ID，默认 primary" },
        start: { type: "string", description: "RFC3339 起始时间" },
        end: { type: "string", description: "RFC3339 结束时间" },
        page_size: { type: "number", description: "每页数量，默认 30" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wps_calendar_event_create",
    label: "创建日历日程",
    description: "在 WPS 日历中创建一个日程。写操作，需要审批后执行。",
    domain: "calendar",
    risk: "write",
    identity: "delegated",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "日程标题" },
        start_at: { type: "string", description: "RFC3339 开始时间" },
        end_at: { type: "string", description: "RFC3339 结束时间" },
        calendar_id: { type: "string", description: "日历 ID，默认 primary" },
        description: { type: "string", description: "日程描述" },
        location: { type: "string", description: "地点" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "wps_drive_file_list",
    label: "查询云文档",
    description: "按关键字搜索云文档，或列出最近访问的文件。",
    domain: "drive",
    risk: "read",
    identity: "delegated",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "文件名关键字" },
        page_size: { type: "number", description: "返回数量，默认 20" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wps_mail_message_list",
    label: "查询邮箱邮件",
    description: "以当前用户 delegated 身份查询收件箱邮件。",
    domain: "mail",
    risk: "read",
    identity: "delegated",
    parameters: {
      type: "object",
      properties: {
        folder: { type: "string", description: "文件夹，默认 inbox" },
        limit: { type: "number", description: "返回数量，默认 10" },
        mailbox_id: { type: "string", description: "邮箱 ID，缺省自动发现" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "wps_im_message_send",
    label: "发送协作消息",
    description: "以应用机器人身份向会话发送消息。写操作，需要审批后执行。",
    domain: "im",
    risk: "write",
    identity: "app",
    parameters: {
      type: "object",
      properties: {
        chat_id: { type: "string", description: "目标会话 ID" },
        text: { type: "string", description: "消息文本" },
      },
      required: ["text"],
      additionalProperties: false,
    },
  },
];

let catalogLoadedFromCli = false;

let toolCatalog: PlatformToolDefinition[] = FRIENDLY_TOOLS.map((tool) => {
  const cliName = CLI_TOOL_ALIASES[tool.name] ?? tool.name;
  const authModes = authModesForCliTool(cliName);
  return {
    ...tool,
    cli_name: cliName,
    auth_modes: authModes,
    identity: authModes.length === 1 ? authModes[0] : tool.identity,
  };
});

export function isToolCatalogFromCli(): boolean {
  return catalogLoadedFromCli;
}

export async function initToolCatalog(): Promise<{ ok: boolean; count: number; error?: string }> {
  const result = await listCliCatalogTools([...WPS_DOMAINS]);
  if (!result.ok || result.tools.length === 0) {
    console.warn(`[tool-catalog] wps365-cli 工具清单加载失败，回退内置目录：${result.error ?? "empty tools"}`);
    return { ok: false, count: toolCatalog.length, error: result.error ?? "empty tools" };
  }
  const friendlyByName = new Map(FRIENDLY_TOOLS.map((tool) => [tool.name, tool]));
  const tools: PlatformToolDefinition[] = [];
  for (const raw of result.tools) {
    const authModes = authModesForCliTool(raw.name);
    const domain = toolDomainForCli(raw.name, raw.id);
    const aliasName = CLI_ALIAS_TOOLS[raw.name];
    if (aliasName) {
      const friendly = friendlyByName.get(aliasName);
      if (!friendly) continue;
      tools.push({
        ...friendly,
        cli_name: raw.name,
        cli_id: raw.id,
        domain,
        auth_modes: authModes,
        identity: authModes.length === 1 ? authModes[0] : friendly.identity,
      });
      continue;
    }
    const description = cleanCliDescription(raw.description) || raw.name;
    tools.push({
      name: raw.name,
      label: description.split("\n")[0].slice(0, 60) || raw.name,
      description,
      domain,
      risk: toolRiskForCliName(raw.name),
      identity: authModes.length === 1 ? authModes[0] : "delegated",
      parameters: sanitizeCliSchema(raw.inputSchema),
      cli_name: raw.name,
      cli_id: raw.id,
      auth_modes: authModes,
    });
  }
  toolCatalog = tools;
  catalogLoadedFromCli = true;
  console.log(`[tool-catalog] loaded ${tools.length} curated WPS MCP tools across ${WPS_DOMAINS.length} domains from wps365-cli`);
  return { ok: true, count: tools.length };
}

export function getAllTools(): PlatformToolDefinition[] {
  return [...toolCatalog, SKILL_RUN_TOOL_DEFINITION as PlatformToolDefinition];
}

export function getToolDef(name: string): PlatformToolDefinition | undefined {
  if (name === SKILL_RUN_TOOL_NAME) return SKILL_RUN_TOOL_DEFINITION as PlatformToolDefinition;
  return toolCatalog.find((tool) => tool.name === name);
}

export function getToolsForDomains(domains: string[]): PlatformToolDefinition[] {
  if (!domains.length) return toolCatalog;
  return toolCatalog.filter((tool) => domains.includes(tool.domain));
}

export function riskOfTool(name: string): ToolRisk {
  return getToolDef(name)?.risk ?? "high-risk";
}

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function parameterHash(args: unknown): string {
  return sha256(canonicalJson(args));
}

function str(args: ToolArgs, key: string, fallback = ""): string {
  const value = args[key];
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function num(args: ToolArgs, key: string, fallback: number): number {
  const value = args[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function firstIdIn(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = firstIdIn(item);
      if (found) return found;
    }
    return undefined;
  }
  if (!value || typeof value !== "object") return undefined;
  const row = value as Record<string, unknown>;
  for (const key of ["mailbox_id", "mailboxId", "id"]) {
    if (typeof row[key] === "string" && row[key]) return row[key];
  }
  for (const item of Object.values(row)) {
    const found = firstIdIn(item);
    if (found) return found;
  }
  return undefined;
}

function summarize(result: { data?: unknown; summary: string }): string {
  const data = result.data;
  if (Array.isArray(data)) return `${result.summary}，共 ${data.length} 条`;
  if (data && typeof data === "object") {
    const row = data as Record<string, unknown>;
    for (const key of ["items", "events", "files", "messages", "mailboxes", "list"]) {
      if (Array.isArray(row[key])) return `${result.summary}，共 ${(row[key] as unknown[]).length} 条`;
    }
    if (typeof row.total === "number" || typeof row.total === "string") {
      return `${result.summary}，共 ${String(row.total)} 条`;
    }
  }
  return result.summary;
}

async function resolveMailboxId(args: ToolArgs): Promise<string | undefined> {
  const explicit = str(args, "mailbox_id");
  if (explicit) return explicit;
  const cacheKey = "wps-agent:mailbox:default";
  try {
    const cached = await cacheGetJson<string>(cacheKey);
    if (cached) return cached;
  } catch {
    // Redis unavailable; fall through to discovery
  }
  const listed = await callCliMcpTool("mail_mailbox_list", { "page-size": 1, token_type: "delegated" }, ["mail"]);
  if (!listed.ok) return undefined;
  const id = firstIdIn(listed.data);
  if (id) {
    try { await cacheSetJson(cacheKey, id, 3600); } catch { /* ignore cache errors */ }
  }
  return id;
}

function rangeBounds(args: ToolArgs): { start?: string; end?: string } {
  const explicitStart = str(args, "start");
  const explicitEnd = str(args, "end");
  if (explicitStart || explicitEnd) {
    return { ...(explicitStart ? { start: explicitStart } : {}), ...(explicitEnd ? { end: explicitEnd } : {}) };
  }
  const range = str(args, "range", "all");
  if (range === "all") return {};
  const start = new Date();
  const end = new Date();
  if (range === "today") {
    end.setUTCHours(23, 59, 59, 0);
  } else {
    start.setUTCHours(0, 0, 0, 0);
    end.setTime(start.getTime() + 7 * 24 * 60 * 60 * 1000);
  }
  return { start: start.toISOString(), end: end.toISOString() };
}

async function sendWpsChatMessage(chatId: string, text: string, ctx?: ToolContext): Promise<ToolExecutionResult> {
  try {
    const auth = ctx?.appId ? await resolveCliAuthForWpsApp(ctx.appId) : undefined;
    const token = await getCliAppAccessToken(auth);
    const baseUrl = (process.env.WPS365_API_BASE ?? "https://openapi.wps.cn").replace(/\/$/, "");
    const response = await fetch(`${baseUrl}/v7/messages/create`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        type: "text",
        receiver: { type: "chat", receiver_id: chatId },
        content: { text: { content: text, type: "markdown" } },
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const raw = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    } catch {
      body = {};
    }
    if (!response.ok || (typeof body.code === "number" && body.code !== 0)) {
      return {
        ok: false,
        data: body.data ?? body,
        summary: `WPS 发送消息失败 HTTP ${response.status}: ${raw.slice(0, 300)}`,
        errorCode: "WPS_TOOL_FAILED",
      };
    }
    const data = body.data ?? body;
    return { ok: true, data, summary: summarize({ data, summary: "消息已发送" }) };
  } catch (error) {
    return {
      ok: false,
      data: null,
      summary: error instanceof Error ? error.message : String(error),
      errorCode: "WPS_TOOL_FAILED",
    };
  }
}

export async function executeWpsTool(name: string, args: ToolArgs, ctx: ToolContext): Promise<ToolExecutionResult> {
  const def = getToolDef(name);
  if (!def) {
    return { ok: false, data: null, summary: `未知工具 ${name}`, errorCode: "TOOL_NOT_FOUND" };
  }
  const authModes = def.auth_modes?.length ? def.auth_modes : [def.identity];
  const delegatedOnly = authModes.length === 1 && authModes[0] === "delegated";
  if (delegatedOnly && !ctx.userId) {
    return { ok: false, data: null, summary: "该工具需要用户 delegated 身份", errorCode: "IDENTITY_REQUIRED" };
  }

  let cliTool: string;
  let cliArgs: Record<string, unknown>;
  let domains: string[];
  const tokenType: AuthMode | undefined = authModes.length === 1 ? authModes[0] : undefined;
  const tokenArg = tokenType ? { token_type: tokenType } : {};

  switch (name) {
    case "wps_calendar_list": {
      cliTool = "calendar_event_list";
      cliArgs = {
        "calendar-id": str(args, "calendar_id", "primary"),
        "page-size": Math.max(1, Math.min(100, num(args, "page_size", 30))),
        ...rangeBounds(args),
        ...tokenArg,
      };
      domains = ["calendar"];
      break;
    }
    case "wps_calendar_event_create": {
      const title = str(args, "title");
      if (!title) return { ok: false, data: null, summary: "缺少 title 参数", errorCode: "INVALID_ARGUMENTS" };
      const startAt = str(args, "start_at", new Date(Date.now() + 60 * 60 * 1000).toISOString());
      const endAt = str(args, "end_at", new Date(new Date(startAt).getTime() + 60 * 60 * 1000).toISOString());
      cliTool = "calendar_event_create";
      cliArgs = {
        "calendar-id": str(args, "calendar_id", "primary"),
        name: title,
        start: startAt,
        end: endAt,
        ...(str(args, "description") ? { description: str(args, "description") } : {}),
        ...(str(args, "location") ? { location: str(args, "location") } : {}),
        ...tokenArg,
      };
      domains = ["calendar"];
      break;
    }
    case "wps_drive_file_list": {
      const query = str(args, "query");
      domains = ["drive"];
      if (query) {
        cliTool = "drive_file_search";
        cliArgs = {
          keyword: query,
          "page-size": Math.max(1, Math.min(100, num(args, "page_size", 20))),
          ...tokenArg,
        };
      } else {
        cliTool = "drive_recent_file_list";
        cliArgs = {
          "page-size": Math.max(1, Math.min(100, num(args, "page_size", 20))),
          ...tokenArg,
        };
      }
      break;
    }
    case "wps_mail_message_list": {
      const mailboxId = await resolveMailboxId(args);
      if (!mailboxId) {
        return { ok: false, data: null, summary: "无法解析邮箱 ID（请检查 delegated WPS 凭据）", errorCode: "MAILBOX_NOT_FOUND" };
      }
      cliTool = "mail_message_list";
      cliArgs = {
        "mailbox-id": mailboxId,
        "folder-id": str(args, "folder", "inbox"),
        "page-size": Math.max(1, Math.min(10, num(args, "limit", 10))),
        token_type: "delegated",
      };
      domains = ["mail"];
      break;
    }
    case "wps_im_message_send": {
      const text = str(args, "text");
      if (!text) return { ok: false, data: null, summary: "缺少 text 参数", errorCode: "INVALID_ARGUMENTS" };
      const chatId = str(args, "chat_id");
      if (!chatId) return { ok: false, data: null, summary: "缺少 chat_id 参数", errorCode: "INVALID_ARGUMENTS" };
      return sendWpsChatMessage(chatId, text, ctx);
    }
    default: {
      cliTool = CLI_TOOL_ALIASES[name] ?? def.cli_name ?? name;
      domains = [def.domain && def.domain !== "other" ? def.domain : toolDomainForCli(cliTool)];
      cliArgs = { ...args };
      delete cliArgs.token_type;
      if (tokenType) cliArgs.token_type = tokenType;
      break;
    }
  }

  const cliAuth = ctx.appId ? await resolveCliAuthForWpsApp(ctx.appId) : undefined;
  const result = await callCliMcpTool(cliTool, cliArgs, domains, 30_000, cliAuth);
  if (!result.ok) {
    return {
      ok: false,
      data: result.data ?? null,
      summary: result.summary,
      errorCode: result.errorCode ?? "WPS_TOOL_FAILED",
    };
  }
  return {
    ok: true,
    data: result.data,
    summary: summarize({ data: result.data, summary: result.summary }),
  };
}
