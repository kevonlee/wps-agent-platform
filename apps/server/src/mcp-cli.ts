import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "./env.js";
import { getSecretSync } from "./vault.js";

export interface CliMcpTool {
  name: string;
  id?: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface CliMcpListResult {
  ok: boolean;
  tools: CliMcpTool[];
  error?: string;
  duration_ms: number;
}

export interface CliToolCallResult {
  ok: boolean;
  data?: unknown;
  summary: string;
  errorCode?: string;
  rawText?: string;
}

export interface WpsCliAuth {
  appRef?: string;
  appId?: string;
  appSecret?: string;
}

export interface WpsAppProfile {
  name: string;
  description: string;
  logo: string;
  companyId: string;
}

const appTokenCaches = new Map<string, { token: string; expiresAt: number }>();
const appAuthConfigDirs = new Map<string, string>();

export async function getCliAppAccessToken(auth?: WpsCliAuth): Promise<string> {
  const injected = getSecretSync("wps_access_token");
  if (injected) return injected;
  const cacheKey = auth?.appRef ?? auth?.appId ?? "default";
  const cached = appTokenCaches.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.token;
  let configDir = env.cliConfigDir;
  if (!configDir) {
    const cachedDir = appAuthConfigDirs.get(cacheKey);
    if (cachedDir) {
      configDir = cachedDir;
    } else {
      configDir = mkdtempSync(path.join(os.tmpdir(), "wps365-auth-"));
      appAuthConfigDirs.set(cacheKey, configDir);
    }
  }
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    WPS365_CONFIG_DIR: configDir,
    WPS365_KEYRING_BACKEND: "file",
    WPS365_AUTH: env.cliAuth || "app",
    WPS365_CLIENT_ID: auth?.appId ?? env.appId,
    WPS365_CLIENT_SECRET: auth?.appSecret ?? getSecretSync("wps_app_secret"),
  };
  delete childEnv.WPS365_ACCESS_TOKEN;
  const token = await new Promise<string>((resolve, reject) => {
    const child = spawn(env.cliPath, ["auth", "token", "--app"], { env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("wps365-cli auth token timed out"));
    }, 20_000);
    timer.unref?.();
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const value = stdout.trim();
      if (code !== 0 || !value) reject(new Error(`wps365-cli auth token failed (${code}): ${stderr.trim().slice(0, 300)}`));
      else resolve(value);
    });
  });
  appTokenCaches.set(cacheKey, { token, expiresAt: Date.now() + 5 * 60 * 1000 });
  return token;
}

interface PendingRequest {
  resolve: (value: Record<string, unknown>) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

function cliAuthEnv(auth: WpsCliAuth | undefined, configDir: string): NodeJS.ProcessEnv {
  const injected = getSecretSync("wps_access_token");
  const appId = auth?.appId ?? env.appId;
  const appSecret = auth?.appSecret ?? getSecretSync("wps_app_secret");
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    WPS365_CONFIG_DIR: configDir,
    WPS365_KEYRING_BACKEND: "file",
    WPS365_AUTH: env.cliAuth || "app",
    WPS365_CLIENT_ID: appId,
    WPS365_CLIENT_SECRET: appSecret,
  };
  if (injected) {
    childEnv.WPS365_ACCESS_TOKEN = injected;
  } else {
    delete childEnv.WPS365_ACCESS_TOKEN;
  }
  return childEnv;
}

export async function fetchCliAppProfile(auth: WpsCliAuth): Promise<WpsAppProfile> {
  const injected = getSecretSync("wps_access_token");
  if (!injected && !auth.appSecret) throw new Error("App Secret 未配置，无法获取 WPS 应用信息");
  const configDir = mkdtempSync(path.join(os.tmpdir(), "wps365-profile-"));
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        env.cliPath,
        ["api", "get", "/v7/developer/applications/current", "--token-type", "app", "-o", "json"],
        { env: cliAuthEnv(auth, configDir), stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("wps365-cli 获取应用信息超时"));
      }, 10_000);
      timer.unref?.();
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
    if (result.code !== 0) {
      throw new Error(`wps365-cli 获取应用信息失败：${result.stderr.trim().slice(0, 240) || `exit ${result.code}`}`);
    }
    let parsed: { code?: number; msg?: string; data?: { name?: unknown; description?: unknown; logo?: unknown; company_id?: unknown } };
    try {
      parsed = JSON.parse(result.stdout) as typeof parsed;
    } catch {
      throw new Error("wps365-cli 应用信息响应不是合法 JSON");
    }
    if (Number(parsed.code ?? 1) !== 0) throw new Error(`WPS 应用信息接口失败：${parsed.msg || parsed.code}`);
    const data = parsed.data ?? {};
    const name = typeof data.name === "string" ? data.name.trim() : "";
    if (!name) throw new Error("WPS 应用信息响应缺少 name");
    return {
      name,
      description: typeof data.description === "string" ? data.description : "",
      logo: typeof data.logo === "string" ? data.logo : "",
      companyId: typeof data.company_id === "string" ? data.company_id : "",
    };
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

export interface CliApiResult {
  code: number;
  message: string;
  data: unknown;
}

export async function callCliApiJson(auth: WpsCliAuth | undefined, method: "GET" | "POST", apiPath: string, timeoutMs = 25_000): Promise<CliApiResult> {
  const configDir = mkdtempSync(path.join(os.tmpdir(), "wps365-api-"));
  try {
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(
        env.cliPath,
        ["api", method.toLowerCase(), apiPath, "--token-type", "app", "-o", "json"],
        { env: cliAuthEnv(auth, configDir), stdio: ["ignore", "pipe", "pipe"] },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("wps365-cli API 调用超时"));
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
    let parsed: { code?: unknown; msg?: unknown; message?: unknown; data?: unknown } | undefined;
    const raw = result.stdout.trim() || result.stderr.trim();
    if (raw) {
      try {
        parsed = JSON.parse(raw) as typeof parsed;
      } catch {
        parsed = undefined;
      }
    }
    const businessCode = Number(parsed?.code ?? (result.code === 0 ? 0 : 1));
    const message = String(parsed?.msg ?? parsed?.message ?? "").trim();
    if (result.code !== 0 || businessCode !== 0) {
      const detail = message || result.stderr.trim() || `exit ${result.code}`;
      throw new Error(`WPS API ${method} ${apiPath.split("?")[0]} 失败：${detail.slice(0, 500)}`);
    }
    if (!parsed) throw new Error(`WPS API ${method} ${apiPath.split("?")[0]} 响应不是合法 JSON`);
    return { code: businessCode, message, data: parsed.data ?? parsed };
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

function normalizeTool(value: unknown): CliMcpTool | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.name !== "string") return null;
  return {
    name: record.name,
    id: typeof record.id === "string" ? record.id : undefined,
    description: typeof record.description === "string" ? record.description : undefined,
    inputSchema: record.inputSchema && typeof record.inputSchema === "object" && !Array.isArray(record.inputSchema)
      ? record.inputSchema as Record<string, unknown>
      : undefined,
  };
}

export async function listCliCatalogTools(domains: string[], timeoutMs = 20_000): Promise<CliMcpListResult> {
  const started = Date.now();
  const configDir = mkdtempSync(path.join(os.tmpdir(), "wps365-catalog-"));
  try {
    const args = ["mcp", "tools", "--json"];
    if (domains.length) args.splice(2, 0, "--domains", domains.join(","));
    const result = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(env.cliPath, args, {
        env: cliAuthEnv(undefined, configDir),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        reject(new Error("wps365-cli mcp tools 超时"));
      }, timeoutMs);
      timer.unref?.();
      child.stdout.on("data", (chunk) => { stdout += String(chunk); });
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => {
        clearTimeout(timer);
        resolve({ code: code ?? 1, stdout, stderr });
      });
    });
    if (result.code !== 0) throw new Error(result.stderr.trim().slice(0, 300) || `exit ${result.code}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Error("wps365-cli mcp tools 输出不是合法 JSON");
    }
    const rawTools = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as Record<string, unknown>).tools)
        ? (parsed as Record<string, unknown>).tools as unknown[]
        : [];
    const tools = rawTools.map(normalizeTool).filter((tool): tool is CliMcpTool => Boolean(tool));
    return { ok: true, tools, duration_ms: Date.now() - started };
  } catch (error) {
    return {
      ok: false,
      tools: [],
      error: error instanceof Error ? error.message : String(error),
      duration_ms: Date.now() - started,
    };
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

class CliMcpSession {
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private stderrText = "";
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private initialized = false;
  private starting: Promise<void> | null = null;
  private tempConfigDir: string | null = null;

  constructor(private readonly domains: string[], private readonly auth?: WpsCliAuth) {}

  private buildEnv(): NodeJS.ProcessEnv {
    const configDir = env.cliConfigDir || (this.tempConfigDir ??= mkdtempSync(path.join(os.tmpdir(), "wps365-mcp-")));
    const token = getSecretSync("wps_access_token");
    return {
      ...process.env,
      WPS365_CONFIG_DIR: configDir,
      WPS365_KEYRING_BACKEND: "file",
      ...(token
        ? { WPS365_ACCESS_TOKEN: token }
        : {
            WPS365_CLIENT_ID: this.auth?.appId ?? env.appId,
            WPS365_CLIENT_SECRET: this.auth?.appSecret ?? getSecretSync("wps_app_secret"),
          }),
      ...(env.cliAuth ? { WPS365_AUTH: env.cliAuth } : {}),
    };
  }

  private rejectAll(error: Error): void {
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error && typeof message.error === "object") {
      const err = message.error as Record<string, unknown>;
      pending.reject(new Error(typeof err.message === "string" ? err.message : JSON.stringify(err)));
      return;
    }
    pending.resolve(message);
  }

  private sendRaw(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.child || this.child.killed) {
      return Promise.reject(new Error("wps365-cli process is not running"));
    }
    const id = this.nextId;
    this.nextId += 1;
    const { promise, resolve, reject } = Promise.withResolvers<Record<string, unknown>>();
    const timer = setTimeout(() => {
      this.pending.delete(id);
      reject(new Error(`wps365-cli MCP ${method} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    this.pending.set(id, { resolve, reject, timer });
    try {
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    } catch (error) {
      this.pending.delete(id);
      clearTimeout(timer);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
    return promise;
  }

  private async start(): Promise<void> {
    if (!existsSync(env.cliPath)) {
      throw new Error(`wps365-cli not found at ${env.cliPath}`);
    }
    const args = ["mcp", "serve"];
    if (this.domains.length) args.push("--domains", this.domains.join(","));
    const child = spawn(env.cliPath, args, {
      env: this.buildEnv(),
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    this.buffer = "";
    this.stderrText = "";
    this.initialized = false;
    child.stderr.on("data", (chunk) => {
      this.stderrText = `${this.stderrText}\n${String(chunk)}`.slice(-4000);
    });
    child.stdout.on("data", (chunk) => {
      this.buffer += String(chunk);
      let newlineIndex = this.buffer.indexOf("\n");
      while (newlineIndex >= 0) {
        const line = this.buffer.slice(0, newlineIndex);
        this.buffer = this.buffer.slice(newlineIndex + 1);
        this.handleLine(line);
        newlineIndex = this.buffer.indexOf("\n");
      }
    });
    child.on("error", (error) => {
      this.rejectAll(error);
    });
    child.on("exit", (code, signal) => {
      const suffix = this.stderrText.trim().slice(-500);
      this.rejectAll(new Error(`wps365-cli exited (code=${code ?? "null"}, signal=${signal ?? "null"})${suffix ? `: ${suffix}` : ""}`));
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
        this.starting = null;
      }
    });
    await this.sendRaw("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "wps-agent-platform", version: "0.2.0" },
    }, 10_000);
    this.initialized = true;
    try {
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    } catch {
      // exit handler settles pending requests
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.child && this.initialized) return;
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  async listTools(timeoutMs = 10_000): Promise<CliMcpTool[]> {
    await this.ensureStarted();
    const response = await this.sendRaw("tools/list", {}, timeoutMs);
    const result = response.result && typeof response.result === "object" && !Array.isArray(response.result)
      ? response.result as Record<string, unknown>
      : {};
    const rawTools = Array.isArray(result.tools) ? result.tools : [];
    return rawTools.map(normalizeTool).filter((tool): tool is CliMcpTool => Boolean(tool));
  }

  async callTool(name: string, args: Record<string, unknown>, timeoutMs = 30_000): Promise<CliToolCallResult> {
    await this.ensureStarted();
    const response = await this.sendRaw("tools/call", { name, arguments: args }, timeoutMs);
    const result = response.result && typeof response.result === "object" && !Array.isArray(response.result)
      ? response.result as Record<string, unknown>
      : {};
    const content = Array.isArray(result.content) ? result.content : [];
    const first = content[0] && typeof content[0] === "object" && !Array.isArray(content[0])
      ? content[0] as Record<string, unknown>
      : {};
    const text = typeof first.text === "string" ? first.text : "";
    if (result.isError === true) {
      return { ok: false, summary: text || "WPS CLI 工具调用失败", errorCode: "WPS_CLI_ERROR", rawText: text };
    }
    if (!text) {
      return { ok: true, data: result, summary: "WPS 工具调用完成" };
    }
    try {
      const envelope = JSON.parse(text) as Record<string, unknown>;
      const code = envelope.code;
      if (code !== undefined && code !== null && String(code) !== "0") {
        return {
          ok: false,
          summary: typeof envelope.msg === "string" ? envelope.msg : `WPS API 返回错误码 ${String(code)}`,
          errorCode: "WPS_API_ERROR",
          rawText: text,
        };
      }
      return { ok: true, data: envelope.data ?? envelope, summary: "WPS 工具调用完成", rawText: text };
    } catch {
      return { ok: true, data: text, summary: "WPS 工具调用完成", rawText: text };
    }
  }

  close(): void {
    this.rejectAll(new Error("wps365-cli session closed"));
    try { this.child?.kill("SIGTERM"); } catch { /* ignore */ }
    this.child = null;
    this.initialized = false;
    this.starting = null;
    if (this.tempConfigDir) {
      rmSync(this.tempConfigDir, { recursive: true, force: true });
      this.tempConfigDir = null;
    }
  }
}

const sessions = new Map<string, CliMcpSession>();

function sessionKey(domains: string[], auth?: WpsCliAuth): { authKey: string; domainsKey: string; key: string } {
  const normalized = [...new Set(domains.map((item) => item.trim()).filter(Boolean))].sort();
  const domainsKey = normalized.join(",") || "all";
  const authKey = auth?.appRef ?? auth?.appId ?? "default";
  return { authKey, domainsKey, key: `${authKey}|${domainsKey}` };
}

function sessionFor(domains: string[], auth?: WpsCliAuth): CliMcpSession {
  const normalized = [...new Set(domains.map((item) => item.trim()).filter(Boolean))].sort();
  const { key } = sessionKey(domains, auth);
  let session = sessions.get(key);
  if (!session) {
    session = new CliMcpSession(normalized, auth);
    sessions.set(key, session);
  }
  return session;
}

export async function listCliMcpTools(domains: string[], timeoutMs = 10_000, auth?: WpsCliAuth): Promise<CliMcpListResult> {
  const started = Date.now();
  const session = sessionFor(domains, auth);
  try {
    const tools = await session.listTools(timeoutMs);
    return { ok: true, tools, duration_ms: Date.now() - started };
  } catch (error) {
    session.close();
    sessions.delete(sessionKey(domains, auth).key);
    return {
      ok: false,
      tools: [],
      error: error instanceof Error ? error.message : String(error),
      duration_ms: Date.now() - started,
    };
  }
}

export async function callCliMcpTool(
  toolName: string,
  args: Record<string, unknown>,
  domains: string[],
  timeoutMs = 30_000,
  auth?: WpsCliAuth,
): Promise<CliToolCallResult> {
  const session = sessionFor(domains, auth);
  try {
    return await session.callTool(toolName, args, timeoutMs);
  } catch (error) {
    session.close();
    const { key } = sessionKey(domains, auth);
    sessions.delete(key);
    const retry = sessionFor(domains, auth);
    try {
      return await retry.callTool(toolName, args, timeoutMs);
    } catch (retryError) {
      retry.close();
      sessions.delete(key);
      return {
        ok: false,
        summary: retryError instanceof Error ? retryError.message : String(retryError),
        errorCode: "WPS_CLI_UNAVAILABLE",
      };
    }
  }
}

export function closeMcpSessions(): void {
  for (const session of sessions.values()) session.close();
  sessions.clear();
}

export const CLI_TOOL_ALIASES: Record<string, string> = {
  wps_calendar_list: "calendar_event_list",
  wps_calendar_event_create: "calendar_event_create",
  wps_drive_file_list: "drive_file_search",
  wps_mail_message_list: "mail_message_list",
  wps_im_message_send: "im_message_send",
};

export const CLI_ALIAS_TOOLS: Record<string, string> = Object.fromEntries(
  Object.entries(CLI_TOOL_ALIASES).map(([platformName, cliName]) => [cliName, platformName]),
);
