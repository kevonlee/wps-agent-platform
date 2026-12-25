import { createHash } from "node:crypto";
import type { ToolDefinition, ToolRisk } from "@wps-agent/contracts";
import { all, get, newId, now, run } from "./db.js";

export type ToolArgs = Record<string, unknown>;

export interface ToolContext {
  runId?: string;
  userId?: string | null;
  identity: "app" | "delegated";
  traceId?: string;
}

export interface ToolExecutionResult {
  ok: boolean;
  data: unknown;
  summary: string;
  errorCode?: string;
}

export const TOOL_CATALOG: ToolDefinition[] = [
  {
    name: "wps_calendar_list",
    label: "查询日历日程",
    description: "查询当前用户或应用的日历日程列表，可按日期范围过滤。",
    domain: "calendar",
    risk: "read",
    identity: "app",
    parameters: {
      type: "object",
      properties: {
        range: { type: "string", description: "today | week | all", default: "all" },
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
    identity: "app",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "日程标题" },
        start_at: { type: "string", description: "ISO8601 开始时间" },
        end_at: { type: "string", description: "ISO8601 结束时间" },
      },
      required: ["title"],
      additionalProperties: false,
    },
  },
  {
    name: "wps_drive_file_list",
    label: "查询云文档",
    description: "列出云文档中的近期文件。",
    domain: "drive",
    risk: "read",
    identity: "app",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "文件名关键字" },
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
        limit: { type: "number", description: "返回数量", default: 10 },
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
  {
    name: "wps_airpage_search",
    label: "搜索智能文档",
    description: "搜索团队智能文档页面。",
    domain: "airpage",
    risk: "read",
    identity: "app",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键字" },
      },
      additionalProperties: false,
    },
  },
];

export function getToolDef(name: string): ToolDefinition | undefined {
  return TOOL_CATALOG.find((tool) => tool.name === name);
}

export function getToolsForDomains(domains: string[]): ToolDefinition[] {
  if (!domains.length) return TOOL_CATALOG;
  return TOOL_CATALOG.filter((tool) => domains.includes(tool.domain));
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

export function executeMockTool(name: string, args: ToolArgs, ctx: ToolContext): ToolExecutionResult {
  const def = getToolDef(name);
  if (!def) {
    return { ok: false, data: null, summary: `未知工具 ${name}`, errorCode: "TOOL_NOT_FOUND" };
  }
  if (def.identity === "delegated" && !ctx.userId) {
    return { ok: false, data: null, summary: "该工具需要用户 delegated 身份", errorCode: "IDENTITY_REQUIRED" };
  }

  switch (name) {
    case "wps_calendar_list": {
      const range = str(args, "range", "all");
      let rows = all<Record<string, unknown>>(
        "SELECT id, title, start_at, end_at, organizer FROM mock_calendar_events ORDER BY start_at ASC",
      );
      if (range === "today") {
        const day = now().slice(0, 10);
        rows = rows.filter((row) => String(row.start_at ?? "").startsWith(day));
      } else if (range === "week") {
        const cutoff = Date.now() + 7 * 24 * 60 * 60 * 1000;
        rows = rows.filter((row) => new Date(String(row.start_at)).getTime() <= cutoff);
      }
      return {
        ok: true,
        data: { items: rows, total: rows.length, range },
        summary: `找到 ${rows.length} 个日程`,
      };
    }
    case "wps_calendar_event_create": {
      const title = str(args, "title");
      if (!title) {
        return { ok: false, data: null, summary: "缺少 title 参数", errorCode: "INVALID_ARGUMENTS" };
      }
      const startAt = str(args, "start_at", new Date(Date.now() + 60 * 60 * 1000).toISOString());
      const endAt = str(args, "end_at", new Date(new Date(startAt).getTime() + 60 * 60 * 1000).toISOString());
      const id = newId("evt");
      run(
        "INSERT INTO mock_calendar_events (id, title, start_at, end_at, organizer, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        id, title, startAt, endAt, ctx.userId ?? "app_bot", now(),
      );
      const event = get<Record<string, unknown>>("SELECT * FROM mock_calendar_events WHERE id = ?", id);
      return { ok: true, data: event, summary: `已创建日程「${title}」` };
    }
    case "wps_drive_file_list": {
      const query = str(args, "query").toLowerCase();
      const files = [
        { file_id: "file_plan", name: "2026 Q1 产品规划.docx", type: "docx", updated_at: "2026-12-24T09:30:00Z", owner: "李雷" },
        { file_id: "file_budget", name: "年度预算拆解.xlsx", type: "xlsx", updated_at: "2026-12-23T14:10:00Z", owner: "韩梅梅" },
        { file_id: "file_notes", name: "客户访谈纪要.md", type: "md", updated_at: "2026-12-22T16:00:00Z", owner: "王芳" },
      ].filter((file) => !query || file.name.toLowerCase().includes(query));
      return { ok: true, data: { items: files, total: files.length }, summary: `找到 ${files.length} 个云文档` };
    }
    case "wps_mail_message_list": {
      const limit = Math.max(1, Math.min(50, num(args, "limit", 10)));
      const emails = [
        { id: "mail_1", from: "product@example.com", subject: "Q1 产品评审会议邀请", received_at: "2026-12-25T08:10:00Z", unread: true },
        { id: "mail_2", from: "finance@example.com", subject: "12 月差旅报销截止提醒", received_at: "2026-12-24T11:20:00Z", unread: false },
        { id: "mail_3", from: "hr@example.com", subject: "年度体检安排", received_at: "2026-12-23T15:00:00Z", unread: false },
      ].slice(0, limit);
      return { ok: true, data: { folder: str(args, "folder", "inbox"), items: emails, total: emails.length }, summary: `找到 ${emails.length} 封邮件` };
    }
    case "wps_im_message_send": {
      const text = str(args, "text");
      if (!text) return { ok: false, data: null, summary: "缺少 text 参数", errorCode: "INVALID_ARGUMENTS" };
      return {
        ok: true,
        data: { message_id: newId("msg"), chat_id: str(args, "chat_id", "demo_chat"), text, status: "SENT" },
        summary: "消息已发送",
      };
    }
    case "wps_airpage_search": {
      const query = str(args, "query").toLowerCase();
      const pages = [
        { page_id: "page_1", title: "Agent 平台接入指南", updated_at: "2026-12-20T10:00:00Z", owner: "平台团队" },
        { page_id: "page_2", title: "WPS 365 应用机器人配置说明", updated_at: "2026-12-18T09:20:00Z", owner: "协作应用团队" },
        { page_id: "page_3", title: "会议纪要模板", updated_at: "2026-12-16T13:45:00Z", owner: "运营团队" },
      ].filter((page) => !query || page.title.toLowerCase().includes(query));
      return { ok: true, data: { items: pages, total: pages.length }, summary: `找到 ${pages.length} 篇文档` };
    }
    default:
      return { ok: false, data: null, summary: `未实现的工具 ${name}`, errorCode: "TOOL_NOT_IMPLEMENTED" };
  }
}
