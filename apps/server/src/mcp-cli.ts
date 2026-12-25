import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "./env.js";

export interface CliMcpTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CliMcpListResult {
  ok: boolean;
  tools: CliMcpTool[];
  error?: string;
  duration_ms: number;
}

function normalizeTool(value: unknown): CliMcpTool | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string") return null;
  return {
    name: record.name,
    description: typeof record.description === "string" ? record.description : undefined,
    inputSchema: record.inputSchema && typeof record.inputSchema === "object" && !Array.isArray(record.inputSchema)
      ? record.inputSchema as Record<string, unknown>
      : undefined,
  };
}

/**
 * 真实 CLI 集成校验：启动隔离的 `wps365-cli mcp serve`，执行 initialize + tools/list。
 * 仅用于验证 MCP 服务可用性与工具清单，不在此处执行写操作。
 */
export async function listCliMcpTools(domains: string[], timeoutMs = 8000): Promise<CliMcpListResult> {
  const started = Date.now();
  if (!existsSync(env.cliPath)) {
    return { ok: false, tools: [], error: `wps365-cli not found at ${env.cliPath}`, duration_ms: Date.now() - started };
  }
  const tempConfig = mkdtempSync(path.join(os.tmpdir(), "wps365-mcp-"));
  const { promise, resolve } = Promise.withResolvers<CliMcpListResult>();
  const child = spawn(env.cliPath, ["mcp", "serve", "--domains", domains.join(",")], {
    env: {
      ...process.env,
      WPS365_CONFIG_DIR: tempConfig,
      WPS365_KEYRING_BACKEND: "file",
      WPS365_ACCESS_TOKEN: process.env.WPS365_ACCESS_TOKEN ?? "dummy",
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  let buffer = "";
  let stderrText = "";
  let settled = false;
  const finish = (result: Omit<CliMcpListResult, "duration_ms">) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { child.kill("SIGTERM"); } catch { /* ignore */ }
    rmSync(tempConfig, { recursive: true, force: true });
    resolve({ ...result, duration_ms: Date.now() - started });
  };
  const timer = setTimeout(() => {
    finish({ ok: false, tools: [], error: `wps365-cli mcp serve timed out after ${timeoutMs}ms` });
  }, timeoutMs);

  child.on("error", (error) => {
    finish({ ok: false, tools: [], error: error.message });
  });
  child.on("exit", (code, signal) => {
    if (!settled) finish({ ok: false, tools: [], error: `wps365-cli exited before tools/list (code=${code ?? "null"}, signal=${signal ?? "null"}) ${stderrText.slice(-500)}`.trim() });
  });
  child.stderr.on("data", (chunk) => {
    const text = String(chunk).trim();
    if (text) stderrText = `${stderrText}\n${text}`.slice(-8000);
  });
  child.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) {
        try {
          const message = JSON.parse(line) as Record<string, unknown>;
          if (message.id === 2) {
            const result = message.result && typeof message.result === "object" && !Array.isArray(message.result)
              ? message.result as Record<string, unknown>
              : {};
            const rawTools = Array.isArray(result.tools) ? result.tools : [];
            const tools = rawTools.map(normalizeTool).filter((tool): tool is CliMcpTool => Boolean(tool));
            finish({ ok: true, tools });
            return;
          }
        } catch {
          // ignore non-JSON startup output
        }
      }
      newlineIndex = buffer.indexOf("\n");
    }
  });

  const send = (payload: unknown) => {
    try {
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // process may have exited; exit/error handler settles
    }
  };
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wps-agent-platform", version: "0.1.0" } },
  });
  send({ jsonrpc: "2.0", method: "notifications/initialized" });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });

  return promise;
}

export const CLI_TOOL_ALIASES: Record<string, string> = {
  wps_calendar_list: "calendar_event_list",
  wps_calendar_event_create: "calendar_event_create",
  wps_drive_file_list: "drive_file_list",
  wps_mail_message_list: "mail_message_list",
  wps_im_message_send: "im_message_send",
};
