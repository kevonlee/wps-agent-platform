import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { strToU8, zipSync } from "fflate";
import { encryptWpsEvent, kso1Authorization, signWpsEvent } from "../src/security.js";
import { canonicalJson, parameterHash } from "../src/catalog.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(serverDir, "../..");
const port = 3107;
const baseUrl = `http://127.0.0.1:${port}`;
const testDbName = "wps_agent_test";
const postgresAdminUrl = process.env.TEST_PG_ADMIN_URL ?? "postgres://wps:wps_dev_password@127.0.0.1:5432/postgres";
const testDatabaseUrl = process.env.TEST_DATABASE_URL ?? `postgres://wps:wps_dev_password@127.0.0.1:5432/${testDbName}`;
const testAppKey = "test_wps_app_key";
const testAppSecret = "test_wps_app_secret";
const testEncryptKey = "test_wps_encrypt_key";

let child: ChildProcess | undefined;
let modelServer: http.Server | undefined;
let wpsServer: http.Server | undefined;
let session = { cookie: "", csrf: "" };
let lastModelMaxTokens: number | undefined;

interface RequestOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  csrf?: string;
  headers?: Record<string, string>;
}

function listen(server: http.Server): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to resolve stub address"));
        return;
      }
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function closeServer(server: http.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise((resolve) => server.close(() => resolve()));
}

function startModelStub(): { server: http.Server; url: Promise<string> } {
  const server = http.createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: [{ id: "stub-model", object: "model" }] }));
      return;
    }
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.statusCode = 404;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || "{}") as {
      model?: string;
      messages?: Array<{ role?: string; content?: unknown }>;
      tools?: unknown[];
      max_tokens?: number;
      max_completion_tokens?: number;
    };
    lastModelMaxTokens = typeof body.max_tokens === "number"
      ? body.max_tokens
      : typeof body.max_completion_tokens === "number"
        ? body.max_completion_tokens
        : undefined;
    const messages = Array.isArray(body.messages) ? body.messages : [];
    let lastUser = -1;
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "user") {
        lastUser = i;
        break;
      }
    }
    const rawContent = lastUser >= 0 ? messages[lastUser].content : "";
    const userText = Array.isArray(rawContent)
      ? rawContent.map((block) => (block && typeof block === "object" ? String((block as Record<string, unknown>).text ?? "") : String(block))).join("")
      : String(rawContent ?? "");
    const after = messages.slice(lastUser + 1);
    const hasToolResult = after.some((message) => message.role === "tool" || message.role === "toolResult");
    const priorUserTexts = messages
      .slice(0, Math.max(0, lastUser))
      .filter((message) => message.role === "user")
      .map((message) => {
        const value = message.content;
        return Array.isArray(value)
          ? value.map((block) => (block && typeof block === "object" ? String((block as Record<string, unknown>).text ?? "") : String(block))).join("")
          : String(value ?? "");
      })
      .join("\n");
    let toolCall: { id: string; name: string; arguments: Record<string, unknown> } | null = null;
    if (!hasToolResult && Array.isArray(body.tools) && body.tools.length > 0) {
       if (userText.includes("原生工具")) {
         toolCall = { id: "call_stub_native", name: "calendar_list", arguments: { "page-size": 2 } };
       } else if (userText.includes("询问") || userText.includes("问我")) {
         toolCall = { id: "call_stub_ask", name: "ask_user", arguments: { question: "请选择颜色", options: ["蓝色", "红色"] } };
       } else if ((userText.includes("新建") || userText.includes("创建")) && (userText.includes("日程") || userText.includes("会议"))) {
        const start = new Date(Date.now() + 24 * 3600 * 1000);
        const end = new Date(start.getTime() + 3600 * 1000);
        toolCall = {
          id: "call_stub_write",
          name: "wps_calendar_event_create",
          arguments: { title: "产品评审会议", start_at: start.toISOString(), end_at: end.toISOString() },
        };
      } else if (userText.includes("邮件")) {
        toolCall = { id: "call_stub_mail", name: "wps_mail_message_list", arguments: { folder: "inbox", limit: 10 } };
      } else if (userText.includes("云文档") || userText.includes("文档")) {
        toolCall = { id: "call_stub_drive", name: "wps_drive_file_list", arguments: { query: "" } };
      } else if (userText.includes("发送消息") || userText.includes("通知")) {
        toolCall = { id: "call_stub_im", name: "wps_im_message_send", arguments: { chat_id: "stub_chat", text: "来自测试的通知" } };
      } else if (userText.includes("日程") || userText.includes("日历")) {
        toolCall = { id: "call_stub_calendar", name: "wps_calendar_list", arguments: { range: "today" } };
      }
    }
    const now = Date.now();
    const id = `chatcmpl-${now}`;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null, usage?: Record<string, unknown>) => {
      const payload: Record<string, unknown> = {
        id,
        object: "chat.completion.chunk",
        created: Math.floor(now / 1000),
        model: body.model ?? "stub-model",
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      };
      if (usage) payload.usage = usage;
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    };
    sendChunk({ role: "assistant" });
    if (toolCall) {
      sendChunk({ tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: "" } }] });
      sendChunk({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(toolCall.arguments) } }] });
      sendChunk({}, "tool_calls", { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    } else {
      const text = hasToolResult
        ? "已完成工具调用。根据查询结果已处理。"
        : userText.includes("刚才聊了什么")
        ? (priorUserTexts.includes("第一轮测试消息") ? "历史记录包含第一轮测试消息" : "没有历史上下文")
        : "你好，我可以帮你查询日历、文档和邮件。";
      sendChunk({ content: text });
      sendChunk({}, "stop", { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 });
    }
    res.write("data: [DONE]\n\n");
    res.end();
  });
  return { server, url: listen(server) };
}

function makeLocalDocx(text: string): Buffer {
  const escaped = text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${escaped}</w:t></w:r></w:p></w:body></w:document>`;
  return Buffer.from(zipSync({ "word/document.xml": strToU8(xml) }));
}

function startWpsStub(): { server: http.Server; url: Promise<string> } {
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    void raw;
    const url = req.url ?? "";
    res.setHeader("content-type", "application/json");
    const reply = (data: unknown) => res.end(JSON.stringify({ code: 0, msg: "ok", data }));
    if (url === "/files/local.docx") {
      res.setHeader("content-type", "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
      res.end(makeLocalDocx("本地文档内容：护苗行动保护孩子"));
      return;
    }
    if (url.includes("/chats/chat_local_file_e2e/messages/wps_msg_local_e2e/resources/") && url.includes("/download")) {
      reply({ url: `http://${req.headers.host}/files/local.docx` });
      return;
    }
    if (url.includes("/developer/applications/current")) {
      reply({ company_id: "company_stub", name: "nico", description: "nico", logo: "" });
      return;
    }
    if (url.includes("mailbox")) {
      reply({ mailboxes: [{ mailbox_id: "mbx_stub_1", name: "收件箱" }] });
      return;
    }
    if (url.includes("/links/link_stub/meta")) {
      reply({ id: "link_stub", url: "https://www.kdocs.cn/l/link_stub", drive_id: "drv_stub", file_id: "file_stub_1", status: "open" });
      return;
    }
    if (url.includes("/drives/drv_stub/files/file_stub_1/content")) {
      reply({ version: "1", src_format: "docx", src_format_detail: "docx", dst_format: "markdown", is_partly_exported: false, attachment_url: "", doc_url: "", file_info: {}, markdown: "# 测试文档\n\n审查结论：通过", plain: "测试文档 审查结论：通过" });
      return;
    }
    if (url.includes("/drives/drv_stub/files/file_stub_1/meta")) {
      reply({ id: "file_stub_1", drive_id: "drv_stub", name: "测试文档.docx", size: 1234, type: "docx" });
      return;
    }
    if (url.includes("mail")) {
      reply({ items: [{ id: "mail_1", subject: "测试邮件" }], total: 1 });
      return;
    }
    if (url.includes("calendar") && req.method === "POST") {
      reply({ id: "evt_stub_1", title: "产品评审会议" });
      return;
    }
    if (url.includes("calendar")) {
      reply({ items: [{ id: "evt_stub_1", title: "真实环境联调日程", start_time: "2026-12-25T16:00:00Z" }], total: 1 });
      return;
    }
    if (url.includes("file") || url.includes("drive")) {
      reply({ items: [{ id: "file_stub_1", name: "测试文档.docx" }], total: 1 });
      return;
    }
    if (url.includes("/messages/create")) {
      reply({ message_id: "stub_msg_1" });
      return;
    }
    if (url.includes("im")) {
      reply({ message_id: "stub_msg_1" });
      return;
    }
    reply({ items: [], total: 0 });
  });
  return { server, url: listen(server) };
}

async function ensureTestDatabase(): Promise<void> {
  const admin = new Pool({ connectionString: postgresAdminUrl });
  try {
    const existing = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [testDbName]);
    if (existing.rowCount === 0) {
      await admin.query(`CREATE DATABASE ${testDbName}`);
    }
  } finally {
    await admin.end();
  }
}

async function request(pathName: string, options: RequestOptions = {}): Promise<{ status: number; json: Record<string, unknown>; data: unknown }> {
  const method = options.method ?? "GET";
  const headers: Record<string, string> = { ...(options.headers ?? {}) };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.cookie) headers.Cookie = options.cookie;
  if (!["GET", "HEAD", "OPTIONS"].includes(method) && options.csrf) headers["X-CSRF-Token"] = options.csrf;
  const response = await fetch(`${baseUrl}${pathName}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const contentType = response.headers.get("content-type") ?? "";
  const data = contentType.includes("json") ? await response.json() : await response.text();
  const json = data && typeof data === "object" && !Array.isArray(data) ? data as Record<string, unknown> : {};
  return { status: response.status, json, data };
}

async function login(email: string): Promise<{ cookie: string; csrf: string; user: Record<string, unknown> }> {
  const response = await fetch(`${baseUrl}/api/v1/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "Admin@123" }),
  });
  expect(response.status).toBe(200);
  const setCookie = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""];
  const cookie = setCookie.map((item) => item.split(";")[0]).filter(Boolean).join("; ");
  const user = await response.json() as Record<string, unknown>;
  return { cookie, csrf: String(user.csrf_token ?? ""), user };
}

async function api(pathName: string, options: RequestOptions = {}): Promise<{ status: number; json: Record<string, unknown>; data: unknown }> {
  return request(pathName, { ...options, cookie: options.cookie ?? session.cookie, csrf: options.csrf ?? session.csrf });
}

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 15000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    const delay = Promise.withResolvers<void>();
    setTimeout(delay.resolve, 250);
    await delay.promise;
  }
  throw new Error("waitFor timeout");
}

async function waitRun(runId: string, statuses: string[], timeoutMs = 15000): Promise<Record<string, unknown>> {
  return waitFor(async () => {
    const result = await api(`/api/v1/runs/${runId}`);
    const run = result.json.run as Record<string, unknown> | undefined;
    if (run && statuses.includes(String(run.status))) return result.json;
    return false;
  }, timeoutMs);
}

beforeAll(async () => {
  await ensureTestDatabase();
  const redis = new Redis(process.env.REDIS_URL ?? "redis://127.0.0.1:6379", { lazyConnect: true, maxRetriesPerRequest: 2 });
  await redis.connect();
  for (const pattern of ["wps-agent:quota:runs:*", "wps-agent:mailbox:*"]) {
    const keys = await redis.keys(pattern);
    if (keys.length) await redis.del(...keys);
  }
  await redis.quit();
  const modelStub = startModelStub();
  const wpsStub = startWpsStub();
  modelServer = modelStub.server;
  wpsServer = wpsStub.server;
  const modelUrl = await modelStub.url;
  const wpsUrl = await wpsStub.url;
  const cliPath = process.env.WPS365_CLI_PATH
    ?? (existsSync("/opt/wps365-cli") ? "/opt/wps365-cli" : path.join(repoRoot, "wps365-cli"));
  const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
  child = spawn(tsxBin, ["src/index.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl,
      DB_RESET_ON_START: "true",
      REDIS_URL: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",
      KAFKA_BROKERS: process.env.KAFKA_BROKERS ?? "127.0.0.1:9092",
      KAFKA_CLIENT_ID: `wps-agent-platform-test-${process.pid}`,
      KAFKA_CONSUMER_GROUP: `wps-agent-platform-test-${process.pid}`,
      KAFKA_TOPIC_PREFIX: `wps-agent-test-${process.pid}-`,
      S3_ENDPOINT: process.env.S3_ENDPOINT ?? "http://127.0.0.1:9000",
      S3_REGION: process.env.S3_REGION ?? "us-east-1",
      S3_ACCESS_KEY: process.env.S3_ACCESS_KEY ?? "minioadmin",
      S3_SECRET_KEY: process.env.S3_SECRET_KEY ?? "minioadmin123",
      S3_BUCKET: process.env.S3_BUCKET ?? "wps-agent-platform-test",
      S3_FORCE_PATH_STYLE: "true",
      VAULT_ADDR: process.env.VAULT_ADDR ?? "http://127.0.0.1:8200",
      VAULT_TOKEN: process.env.VAULT_TOKEN ?? "root",
      VAULT_KV_MOUNT: process.env.VAULT_KV_MOUNT ?? "secret",
      VAULT_SECRET_PATH: "wps-agent-platform-test",
      VAULT_BOOTSTRAP_FROM_ENV: "true",
      MODEL_PROVIDER: "openai-compatible",
      MODEL_BASE_URL: `${modelUrl}/v1`,
      MODEL_API_KEY: "test-model-key",
      MODEL_NAME: "stub-model",
      MODEL_CONTEXT_WINDOW: "128000",
      MODEL_MAX_TOKENS: "4096",
      WPS_APP_ID: "app_demo_wps",
      WPS_APP_SECRET: testAppSecret,
      WPS_ENCRYPT_KEY: testEncryptKey,
      WPS_APP_KEY: testAppKey,
      WPS_ALLOW_UNSIGNED: "true",
      WPS_MCP_MODE: "cli",
      WPS365_CLI_PATH: cliPath,
      WPS365_API_BASE: wpsUrl,
      WPS365_ACCESS_TOKEN: "dummy",
      WPS365_AUTH: "",
      WPS365_CONFIG_DIR: "",
      SEED_DEMO_DATA: "false",
      RUN_REAPER_INTERVAL_MS: "5000",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    if (!text.includes("ExperimentalWarning") && !text.includes("TimeoutNegativeWarning")) process.stderr.write(`[test-server] ${text}`);
  });
  await waitFor(async () => {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      return response.ok;
    } catch {
      return false;
    }
  }, 30000);
  const admin = await login("admin@wps.local");
  session = { cookie: admin.cookie, csrf: admin.csrf };
}, 60000);

afterAll(async () => {
  child?.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  await Promise.all([closeServer(modelServer), closeServer(wpsServer)]);
});

describe("platform API", () => {
  it("authenticates, exposes deployment and overview, and enforces CSRF", async () => {
    const me = await api("/api/v1/auth/me");
    expect(me.status).toBe(200);
    expect(me.json.role).toBe("platform_admin");
    expect(Array.isArray(me.json.permissions)).toBe(true);

    const deployment = await api("/api/v1/deployment");
    expect(deployment.status).toBe(200);
    expect((deployment.json.active_release as Record<string, unknown>).release_no).toBe(1);
    expect(deployment.json.apps_count).toBe(1);
    expect(deployment.json.bots_count).toBe(1);

    const overview = await api("/api/v1/runtime/overview");
    expect(overview.status).toBe(200);
    expect(Array.isArray(overview.json.services)).toBe(true);

    const noCsrf = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "hi" }, csrf: "" });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.json.code).toBe("CSRF_FAILED");
  });

  it("loads the full WPS MCP catalog, validates it against the CLI, and runs native tools", async () => {
    const servers = await api("/api/v1/mcp-servers");
    expect(servers.status).toBe(200);
    const items = servers.json.items as Array<Record<string, unknown>>;
    expect(items.length).toBe(9);
    const domains = new Set(items.flatMap((server) => server.domains as string[]));
    expect([...domains].sort()).toEqual(["airpage", "airsheet", "calendar", "dbsheet", "drive", "im", "mail", "meeting", "user"].sort());
    const toolNames = new Set(items.flatMap((server) => (server.tools_snapshot as Array<Record<string, unknown>>).map((tool) => String(tool.name))));
    expect(toolNames.size).toBe(120);
    expect(toolNames.has("wps_calendar_list")).toBe(true);
    expect(toolNames.has("calendar_list")).toBe(true);
    expect(toolNames.has("dbsheet_record_list")).toBe(true);
    expect(toolNames.has("airpage_block_get")).toBe(true);
    expect(toolNames.has("airsheet_data_get")).toBe(true);
    expect(items.some((server) => server.id === "mcp_core")).toBe(false);
    const expectedCounts: Record<string, number> = {
      mcp_calendar: 25, mcp_drive: 23, mcp_im: 15, mcp_mail: 8, mcp_user: 5,
      mcp_dbsheet: 14, mcp_meeting: 13, mcp_airpage: 9, mcp_airsheet: 8,
    };
    for (const server of items) {
      const id = String(server.id);
      expect(server.tool_count).toBe(expectedCounts[id]);
      expect((server.domains as string[])).toHaveLength(1);
      const domain = (server.domains as string[])[0];
      expect((server.tools_snapshot as Array<Record<string, unknown>>).every((tool) => tool.domain === domain)).toBe(true);
    }
    const detail = await api("/api/v1/agents/agent_main");
    const catalog = detail.json.catalog as Record<string, unknown>;
    expect(catalog.tools as unknown[]).toHaveLength(121);
    expect((catalog.tools as Array<Record<string, unknown>>).some((tool) => tool.name === "skill_run")).toBe(true);
    const catalogServers = catalog.mcp_servers as Array<Record<string, unknown>>;
    expect(catalogServers).toHaveLength(9);
    expect(catalogServers.find((server) => server.id === "mcp_calendar")?.tool_count).toBe(25);
    const validation = await api("/api/v1/mcp-servers/mcp_airpage/validate", { method: "POST" });
    expect(validation.status).toBe(200);
    expect(validation.json.ok).toBe(true);
    expect((validation.json.cli as Record<string, unknown>).tools_count).toBe(9);

    const sim = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "用原生工具列出全部日历", user_id: "u_demo", chat_id: "chat_native_tool" } });
    expect(sim.status).toBe(200);
    const runId = String(sim.json.run_id);
    const done = await waitRun(runId, ["SUCCEEDED", "FAILED"], 20000);
    expect((done.run as Record<string, unknown>).status).toBe("SUCCEEDED");
    const steps = done.steps as Array<Record<string, unknown>>;
    expect(steps.some((step) => step.tool_name === "calendar_list" && step.status === "SUCCEEDED")).toBe(true);
  }, 30000);

  it("runs a read-only Pi Agent conversation with calendar_list tool through real CLI", async () => {
    const sim = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "帮我查一下今天的日程", user_id: "u_demo", chat_id: "chat_test_read" } });
    expect(sim.status).toBe(200);
    const runId = String(sim.json.run_id);
    expect(runId).toBeTruthy();
    const detail = await waitRun(runId, ["SUCCEEDED", "FAILED"]);
    expect((detail.run as Record<string, unknown>).status).toBe("SUCCEEDED");
    const steps = detail.steps as Array<Record<string, unknown>>;
    expect(steps.some((step) => step.tool_name === "wps_calendar_list" && step.status === "SUCCEEDED")).toBe(true);
    const events = detail.events as Array<Record<string, unknown>>;
    expect(events.some((event) => event.type === "assistant_message")).toBe(true);
    const conversationId = String((detail.run as Record<string, unknown>).conversation_id);
    const rows = await waitFor(async () => {
      const messages = await api(`/api/v1/conversations/${conversationId}/messages`);
      const items = messages.json.items as Array<Record<string, unknown>>;
      return items.some((message) => message.direction === "outbound") ? items : false;
    }, 15000);
    expect(rows.some((message) => message.direction === "outbound")).toBe(true);
  }, 20000);

  it("passes prior conversation messages as context to the next run", async () => {
    const first = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "第一轮测试消息：暗号ABC", user_id: "u_history", chat_id: "chat_history" },
    });
    expect(first.status).toBe(200);
    const firstDone = await waitRun(String(first.json.run_id), ["SUCCEEDED", "FAILED"], 20000);
    expect((firstDone.run as Record<string, unknown>).status).toBe("SUCCEEDED");

    const second = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "我们刚才聊了什么", user_id: "u_history", chat_id: "chat_history" },
    });
    expect(second.status).toBe(200);
    const secondDone = await waitRun(String(second.json.run_id), ["SUCCEEDED", "FAILED"], 20000);
    expect((secondDone.run as Record<string, unknown>).status).toBe("SUCCEEDED");
    const conversationId = String((secondDone.run as Record<string, unknown>).conversation_id);
    const rows = await waitFor(async () => {
      const response = await api(`/api/v1/conversations/${conversationId}/messages`);
      const items = response.json.items as Array<Record<string, unknown>>;
      return items.some((message) => message.direction === "outbound" && String(message.content).includes("历史记录包含第一轮测试消息")) ? items : false;
    }, 15000);
    expect(rows.some((message) => String(message.content).includes("历史记录包含第一轮测试消息"))).toBe(true);
  }, 30000);


  it("pauses write tool for approval and resumes after approval", async () => {
    const sim = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "帮我新建一个明天上午10点的产品评审会议日程", user_id: "u_demo", chat_id: "chat_test_write" } });
    expect(sim.status).toBe(200);
    const runId = String(sim.json.run_id);
    const waiting = await waitRun(runId, ["WAITING_APPROVAL", "FAILED"]);
    expect((waiting.run as Record<string, unknown>).status).toBe("WAITING_APPROVAL");
    const approvals = await api("/api/v1/approvals?status=PENDING");
    const pending = (approvals.json.items as Array<Record<string, unknown>>).find((approval) => approval.run_id === runId);
    expect(pending).toBeTruthy();
    const developer = await login("dev@wps.local");
    const denied = await request(`/api/v1/approvals/${String(pending?.id)}/decision`, {
      method: "POST",
      cookie: developer.cookie,
      csrf: developer.csrf,
      body: { decision: "approve", reason: "not my request", parameter_hash: pending?.parameter_hash },
    });
    expect(denied.status).toBe(403);
    expect(denied.json.code).toBe("APPROVAL_FORBIDDEN");
    const decision = await api(`/api/v1/approvals/${String(pending?.id)}/decision`, {
      method: "POST",
      body: { decision: "approve", reason: "test approval", parameter_hash: pending?.parameter_hash },
    });
    expect(decision.status).toBe(200);
    expect(decision.json.status).toBe("APPROVED");
    const done = await waitRun(runId, ["SUCCEEDED", "FAILED"]);
    expect((done.run as Record<string, unknown>).status).toBe("SUCCEEDED");
    const steps = done.steps as Array<Record<string, unknown>>;
    expect(steps.some((step) => step.tool_name === "wps_calendar_event_create" && step.status === "SUCCEEDED")).toBe(true);
  }, 20000);

  it("lets the requester approve via chat reply and supports ask_user pause/resume", async () => {
    const sim = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "帮我新建一个明天上午10点的产品评审会议日程", user_id: "u_self_approve", chat_id: "chat_self_approve" },
    });
    expect(sim.status).toBe(200);
    const runId = String(sim.json.run_id);
    const waiting = await waitRun(runId, ["WAITING_APPROVAL", "FAILED"]);
    expect((waiting.run as Record<string, unknown>).status).toBe("WAITING_APPROVAL");
    const reply = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "批准", user_id: "u_self_approve", chat_id: "chat_self_approve" },
    });
    expect(reply.status).toBe(200);
    const done = await waitRun(runId, ["SUCCEEDED", "FAILED"]);
    expect((done.run as Record<string, unknown>).status).toBe("SUCCEEDED");

    const askSim = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "请先询问我喜欢的颜色", user_id: "u_ask", chat_id: "chat_ask" },
    });
    expect(askSim.status).toBe(200);
    const askRunId = String(askSim.json.run_id);
    const waitingInput = await waitRun(askRunId, ["WAITING_INPUT", "FAILED"]);
    expect((waitingInput.run as Record<string, unknown>).status).toBe("WAITING_INPUT");
    const answer = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "蓝色", user_id: "u_ask", chat_id: "chat_ask" },
    });
    expect(answer.status).toBe(200);
    const askDone = await waitRun(askRunId, ["SUCCEEDED", "FAILED"]);
    expect((askDone.run as Record<string, unknown>).status).toBe("SUCCEEDED");

    const cardSim = await api("/api/v1/dev/simulate-message", {
      method: "POST",
      body: { text: "帮我新建一个明天上午10点的产品评审会议日程", user_id: "u_card_self", chat_id: "chat_card_self" },
    });
    expect(cardSim.status).toBe(200);
    const cardRunId = String(cardSim.json.run_id);
    const cardWaiting = await waitRun(cardRunId, ["WAITING_APPROVAL", "FAILED"]);
    expect((cardWaiting.run as Record<string, unknown>).status).toBe("WAITING_APPROVAL");
    const cardApprovals = await api("/api/v1/approvals?status=PENDING");
    const cardPending = (cardApprovals.json.items as Array<Record<string, unknown>>).find((approval) => approval.run_id === cardRunId);
    expect(cardPending).toBeTruthy();
    const callbackBody = {
      callback_name: "xz_card",
      app_id: "app_demo_wps",
      actor: { user_id: "u_card_self" },
      sender: { id: "u_card_self" },
      data: {
        approval_id: cardPending?.id,
        decision: "approve",
        parameter_hash: cardPending?.parameter_hash,
      },
    };
    const callbackRaw = JSON.stringify(callbackBody);
    const callbackDate = new Date().toUTCString();
    const callbackAuth = kso1Authorization({
      accessKey: "app_demo_wps",
      method: "POST",
      requestUri: "/webhooks/wps/callback",
      contentType: "application/json",
      ksoDate: callbackDate,
      rawBody: callbackRaw,
      secretKey: testEncryptKey,
    });
    const callbackResponse = await request("/webhooks/wps/callback", {
      method: "POST",
      body: callbackBody,
      headers: { "X-Kso-Date": callbackDate, "X-Kso-Authorization": callbackAuth },
    });
    expect(callbackResponse.status).toBe(200);
    const cardDone = await waitRun(cardRunId, ["SUCCEEDED", "FAILED"]);
    expect((cardDone.run as Record<string, unknown>).status).toBe("SUCCEEDED");
  }, 30000);

  it("times out stale waiting, running, and approval runs", async () => {
    const staleAt = "2020-01-01T00:00:00.000Z";
    const db = new Pool({ connectionString: testDatabaseUrl });
    try {
      const inputSim = await api("/api/v1/dev/simulate-message", {
        method: "POST",
        body: { text: "请先询问我喜欢的颜色", user_id: "u_reap_input", chat_id: "chat_reap_input" },
      });
      const inputRunId = String(inputSim.json.run_id);
      const inputWaiting = await waitRun(inputRunId, ["WAITING_INPUT", "FAILED"]);
      expect((inputWaiting.run as Record<string, unknown>).status).toBe("WAITING_INPUT");
      await db.query("UPDATE runs SET updated_at = $1 WHERE id = $2", [staleAt, inputRunId]);

      const approvalSim = await api("/api/v1/dev/simulate-message", {
        method: "POST",
        body: { text: "帮我新建一个明天上午10点的产品评审会议日程", user_id: "u_reap_approval", chat_id: "chat_reap_approval" },
      });
      const approvalRunId = String(approvalSim.json.run_id);
      const approvalWaiting = await waitRun(approvalRunId, ["WAITING_APPROVAL", "FAILED"]);
      expect((approvalWaiting.run as Record<string, unknown>).status).toBe("WAITING_APPROVAL");
      const pendingApprovals = await api("/api/v1/approvals?status=PENDING");
      const pendingApproval = (pendingApprovals.json.items as Array<Record<string, unknown>>).find((item) => item.run_id === approvalRunId);
      expect(pendingApproval).toBeTruthy();
      await db.query("UPDATE approvals SET expires_at = $1 WHERE id = $2", [staleAt, String(pendingApproval?.id)]);
      await db.query("UPDATE runs SET updated_at = $1 WHERE id = $2", [staleAt, approvalRunId]);

      const runningSim = await api("/api/v1/dev/simulate-message", {
        method: "POST",
        body: { text: "请先询问我喜欢的颜色", user_id: "u_reap_running", chat_id: "chat_reap_running" },
      });
      const runningRunId = String(runningSim.json.run_id);
      const runningWaiting = await waitRun(runningRunId, ["WAITING_INPUT", "FAILED"]);
      expect((runningWaiting.run as Record<string, unknown>).status).toBe("WAITING_INPUT");
      await db.query(
        "UPDATE runs SET status = 'RUNNING', lease_owner = 'stale-worker', lease_expires_at = $1, updated_at = $1 WHERE id = $2",
        [staleAt, runningRunId],
      );

      const reaped = await waitFor(async () => {
        const [inputDetail, approvalDetail, runningDetail] = await Promise.all([
          api(`/api/v1/runs/${inputRunId}`),
          api(`/api/v1/runs/${approvalRunId}`),
          api(`/api/v1/runs/${runningRunId}`),
        ]);
        const inputRun = inputDetail.json.run as Record<string, unknown>;
        const approvalRun = approvalDetail.json.run as Record<string, unknown>;
        const runningRun = runningDetail.json.run as Record<string, unknown>;
        if ([inputRun, approvalRun, runningRun].every((run) => run?.status === "TIMED_OUT")) {
          return { inputRun, approvalRun, runningRun };
        }
        return false;
      }, 15000);
      expect(reaped.inputRun.error_code).toBe("INPUT_TIMEOUT");
      expect(reaped.approvalRun.error_code).toBe("APPROVAL_EXPIRED");
      expect(reaped.runningRun.error_code).toBe("RUN_LEASE_EXPIRED");

      const expiredApproval = await api(`/api/v1/approvals/${String(pendingApproval?.id)}`);
      expect((expiredApproval.json.approval as Record<string, unknown> | undefined)?.status ?? expiredApproval.json.status).toBe("EXPIRED");

      const nextSim = await api("/api/v1/dev/simulate-message", {
        method: "POST",
        body: { text: "帮我查一下今天的日程", user_id: "u_reap_input", chat_id: "chat_reap_input" },
      });
      expect(String(nextSim.json.run_id)).not.toBe(inputRunId);
      const nextDone = await waitRun(String(nextSim.json.run_id), ["SUCCEEDED", "FAILED"], 20000);
      expect((nextDone.run as Record<string, unknown>).status).toBe("SUCCEEDED");
    } finally {
      await db.end();
    }
  }, 30000);

  it("persists MCP, skill and Pi plugin bindings on agent versions", async () => {
    const created = await api("/api/v1/agents", {
      method: "POST",
      body: { name: "能力配置测试 Agent", description: "验证 MCP / Skill / 插件绑定" },
    });
    expect(created.status).toBe(200);
    const agentId = String(created.json.id);

    const upload = await api("/api/v1/skills/uploads", {
      method: "POST",
      body: { filename: "doc-review.md", size_bytes: 24 },
    });
    expect(upload.status).toBe(200);
    const uploadId = String(upload.json.upload_id);
    const put = await fetch(`${baseUrl}/api/v1/skills/uploads/${uploadId}`, {
      method: "PUT",
      headers: {
        Cookie: session.cookie,
        "X-CSRF-Token": session.csrf,
        "Content-Type": "application/octet-stream",
      },
      body: Buffer.from("# 文档审查\n\n检查标题与结论。"),
    });
    expect(put.status).toBe(200);
    const skill = await api("/api/v1/skills", {
      method: "POST",
      body: { upload_id: uploadId, name: "文档审查 Skill", version: "1.0.0", description: "检查文档格式" },
    });
    expect(skill.status).toBe(200);
    const skillId = String(skill.json.id);
    expect((await api(`/api/v1/skills/${skillId}/scan`, { method: "POST" })).json.ok).toBe(true);
    expect((await api(`/api/v1/skills/${skillId}/approve`, { method: "POST" })).status).toBe(200);

    const plugin = await api("/api/v1/plugins", {
      method: "POST",
      body: { name: "审查插件", version: "1.0.0", description: "Pi 审查插件", signature: "test-signature", manifest: { entry: "index.js" } },
    });
    expect(plugin.status).toBe(200);
    const pluginId = String(plugin.json.id);

    const version = await api(`/api/v1/agents/${agentId}/versions`, {
      method: "POST",
      body: {
        system_prompt: "测试配置绑定。",
        allow_tools: ["calendar_list"],
        mcp_server_ids: ["mcp_calendar"],
        skill_ids: [skillId],
        plugin_ids: [pluginId],
      },
    });
    expect(version.status).toBe(200);
    const versionId = String(version.json.id);
    const versionDetail = await api(`/api/v1/agents/${agentId}/versions/${versionId}`);
    expect(versionDetail.status).toBe(200);
    expect(versionDetail.json.mcp_server_ids).toEqual(["mcp_calendar"]);
    expect(versionDetail.json.skill_ids).toEqual([skillId]);
    expect(versionDetail.json.plugin_ids).toEqual([pluginId]);
    const validated = await api(`/api/v1/agents/${agentId}/versions/${versionId}/validate`, { method: "POST" });
    expect(validated.status).toBe(200);
    expect(validated.json.ok).toBe(true);

    const emptyVersion = await api(`/api/v1/agents/${agentId}/versions`, {
      method: "POST",
      body: {
        system_prompt: "空绑定测试。",
        allow_tools: [],
        mcp_server_ids: [],
        skill_ids: [],
        plugin_ids: [],
      },
    });
    expect(emptyVersion.status).toBe(200);
    const emptyDetail = await api(`/api/v1/agents/${agentId}/versions/${String(emptyVersion.json.id)}`);
    expect(emptyDetail.json.mcp_server_ids).toEqual([]);
    expect(emptyDetail.json.skill_ids).toEqual([]);
    expect(emptyDetail.json.plugin_ids).toEqual([]);

    await api(`/api/v1/plugins/${pluginId}/disable`, { method: "POST" });
    await api(`/api/v1/skills/${skillId}/disable`, { method: "POST" });
    const cleanup = await api(`/api/v1/agents/${agentId}`, { method: "DELETE" });
    expect(cleanup.status).toBe(200);
  }, 30000);

  it("creates, validates, publishes, canaries, activates, and rolls back a release", async () => {
    const version = await api("/api/v1/agents/agent_main/versions", {
      method: "POST",
      body: {
        system_prompt: "你是测试 Agent，回答简洁。",
        model_route_id: "route_main",
        allow_tools: ["wps_calendar_list", "wps_drive_file_list"],
      },
    });
    expect(version.status).toBe(200);
    const versionId = String(version.json.id);
    const validate = await api(`/api/v1/agents/agent_main/versions/${versionId}/validate`, { method: "POST" });
    expect(validate.status).toBe(200);
    expect(validate.json.ok).toBe(true);

    const test = await api(`/api/v1/agents/agent_main/versions/${versionId}/test`, { method: "POST", body: { message: "帮我查一下今天的日程" } });
    expect(test.status).toBe(200);
    expect(String(test.json.reply)).toContain("已完成工具调用");

    const release = await api("/api/v1/config-releases", { method: "POST", body: { agent_version_id: versionId, notes: "integration test" } });
    expect(release.status).toBe(200);
    const releaseId = String(release.json.id);
    expect(release.json.status).toBe("CANDIDATE");

    const canary = await api(`/api/v1/config-releases/${releaseId}/canary`, { method: "POST", body: { percent: 10 } });
    expect(canary.status).toBe(200);
    expect(canary.json.status).toBe("CANARY");

    const activate = await api(`/api/v1/config-releases/${releaseId}/activate`, { method: "POST" });
    expect(activate.status).toBe(200);
    const deployment = await api("/api/v1/deployment");
    expect(String((deployment.json.state as Record<string, unknown>).active_release_id)).toBe(releaseId);

    const rollback = await api("/api/v1/config-releases/rel_1/rollback", { method: "POST" });
    expect(rollback.status).toBe(200);
    const after = await api("/api/v1/deployment");
    expect(String((after.json.state as Record<string, unknown>).active_release_id)).toBe("rel_1");
  }, 20000);

  it("verifies and decrypts signed WPS events and handles challenge", async () => {
    const challenge = await request("/webhooks/wps/challenge", { method: "POST", body: { challenge: "abc-123" } });
    expect(challenge.status).toBe(200);
    expect(challenge.json.challenge).toBe("abc-123");

    const eventVerify = await request("/webhooks/wps/event", {
      method: "POST",
      body: { challenge: "wps-verify-123" },
      headers: { "X-Kso-Date": new Date().toUTCString(), "X-Kso-Authorization": "KSO-1 app_demo_wps:stub" },
    });
    expect(eventVerify.status).toBe(200);
    expect(eventVerify.json.challenge).toBe("wps-verify-123");

    const appEventVerify = await request("/webhooks/wps/apps/app_demo_wps/event", {
      method: "POST",
      body: { challenge: "wps-verify-app-123" },
    });
    expect(appEventVerify.status).toBe(200);
    expect(appEventVerify.json.challenge).toBe("wps-verify-app-123");

    const appEventProbe = await request("/webhooks/wps/apps/app_demo_wps/event");
    expect(appEventProbe.status).toBe(200);
    expect(appEventProbe.json).toMatchObject({ ok: true, endpoint: "event" });

    const cardVerify = await request("/webhooks/wps/callback", { method: "POST", body: { challenge: "card-verify-123" } });
    expect(cardVerify.status).toBe(200);
    expect(cardVerify.json.challenge).toBe("card-verify-123");

    const callbackBody = {
      callback_name: "xz_card",
      app_id: "app_demo_wps",
      data: { approval_id: "appr_missing", decision: "approve" },
    };
    const callbackRaw = JSON.stringify(callbackBody);
    const callbackDate = new Date().toUTCString();
    const callbackAuth = kso1Authorization({
      accessKey: "app_demo_wps",
      method: "POST",
      requestUri: "/webhooks/wps/callback",
      contentType: "application/json",
      ksoDate: callbackDate,
      rawBody: callbackRaw,
      secretKey: testEncryptKey,
    });
    const callbackResponse = await request("/webhooks/wps/callback", {
      method: "POST",
      body: callbackBody,
      headers: { "X-Kso-Date": callbackDate, "X-Kso-Authorization": callbackAuth },
    });
    expect(callbackResponse.status).toBe(200);
    expect(callbackResponse.json.code).toBe(0);

    const nonce = "1234567890abcdef";
    const time = String(Math.floor(Date.now() / 1000));
    const eventPayload = {
      chat: { id: "chat_e2e", type: "p2p" },
      company_id: "company_e2e",
      message: { id: "wps_msg_e2e", type: "text", content: { text: { content: "帮我查一下本周日程" } } },
      send_time: Number(time) * 1000,
      sender: { id: "u_e2e", type: "user" },
    };
    const plain = JSON.stringify(eventPayload);
    const encryptedData = encryptWpsEvent(plain, nonce, testAppSecret);
    const signature = signWpsEvent({ appId: "app_demo_wps", topic: "kso.app_chat.message", nonce, time, encryptedData, appKey: testAppSecret });
    const response = await request("/webhooks/wps/event", {
      method: "POST",
      body: { topic: "kso.app_chat.message", operation: "create", time: Number(time), nonce, encrypted_data: encryptedData, signature },
    });
    expect(response.status).toBe(200);
    expect(response.json.ok).toBe(true);
    const conversation = await waitFor(async () => {
      const result = await api("/api/v1/conversations?user_id=u_e2e");
      const items = result.json.items as Array<Record<string, unknown>> | undefined;
      return items && items.length ? items[0] : false;
    }, 15000);
    expect(conversation.chat_id).toBe("chat_e2e");
  }, 20000);

  it("receives a WPS file message, stores attachment metadata and passes extracted content to the agent", async () => {
    const nonce = "fileeventnonce16";
    const time = String(Math.floor(Date.now() / 1000));
    const filePayload = {
      chat: { id: "chat_file_e2e", type: "p2p" },
      company_id: "company_e2e",
      message: {
        id: "wps_msg_file_e2e",
        type: "file",
        content: { file: { type: "cloud", cloud: { id: "file_stub_1", link_id: "link_stub", link_url: "https://www.kdocs.cn/l/link_stub" } } },
      },
      send_time: Number(time) * 1000,
      sender: { id: "u_file", type: "user" },
    };
    const encryptedData = encryptWpsEvent(JSON.stringify(filePayload), nonce, testAppSecret);
    const signature = signWpsEvent({ appId: "app_demo_wps", topic: "kso.app_chat.message", nonce, time, encryptedData, appKey: testAppSecret });
    const response = await request("/webhooks/wps/event", {
      method: "POST",
      body: { topic: "kso.app_chat.message", operation: "create", time: Number(time), nonce, encrypted_data: encryptedData, signature },
    });
    expect(response.status).toBe(200);
    expect(response.json.ok).toBe(true);
    const detail = await waitFor(async () => {
      const conversations = await api("/api/v1/conversations?user_id=u_file");
      const items = conversations.json.items as Array<Record<string, unknown>> | undefined;
      if (!items?.length) return false;
      const result = await api(`/api/v1/conversations/${String(items[0].id)}`);
      const messages = result.json.messages as Array<Record<string, unknown>>;
      return messages.length ? result.json : false;
    }, 20000);
    const message = (detail.messages as Array<Record<string, unknown>>)[0];
    expect(String(message.content)).toContain("测试文档.docx");
    expect(String(message.content)).toContain("审查结论：通过");
    const attachments = message.attachments as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].cloud_file_id).toBe("file_stub_1");
    expect(attachments[0].link_id).toBe("link_stub");
    expect(attachments[0].resolved).toBe(true);
    expect(String(attachments[0].content_ref)).toMatch(/^s3:\/\//);

    const conversationRecord = detail.conversation as Record<string, unknown>;
    const conversationId = String(conversationRecord.id);
    const promptMessages = await waitFor(async () => {
      const current = await api(`/api/v1/conversations/${conversationId}`);
      const messages = current.json.messages as Array<Record<string, unknown>>;
      const prompt = messages.find((item) => item.direction === "outbound" && String(item.content).includes("请问您希望我如何处理"));
      return prompt ? messages : false;
    }, 10000);
    expect(promptMessages.some((item) => String(item.content).includes("已收到文件：测试文档.docx"))).toBe(true);
    const beforeIntent = await api(`/api/v1/conversations/${conversationId}`);
    expect((beforeIntent.json.runs as unknown[]).length).toBe(0);

    const intentNonce = "fileintentnonce16";
    const intentTime = String(Math.floor(Date.now() / 1000));
    const intentPayload = {
      chat: { id: "chat_file_e2e", type: "p2p" },
      company_id: "company_e2e",
      message: {
        id: "wps_msg_file_intent_e2e",
        type: "text",
        content: { text: { content: "请帮我总结一下这个文件" } },
      },
      send_time: Number(intentTime) * 1000,
      sender: { id: "u_file", type: "user" },
    };
    const intentEncrypted = encryptWpsEvent(JSON.stringify(intentPayload), intentNonce, testAppSecret);
    const intentSignature = signWpsEvent({ appId: "app_demo_wps", topic: "kso.app_chat.message", nonce: intentNonce, time: intentTime, encryptedData: intentEncrypted, appKey: testAppSecret });
    const intentResponse = await request("/webhooks/wps/event", {
      method: "POST",
      body: { topic: "kso.app_chat.message", operation: "create", time: Number(intentTime), nonce: intentNonce, encrypted_data: intentEncrypted, signature: intentSignature },
    });
    expect(intentResponse.status).toBe(200);
    const intentRun = await waitFor(async () => {
      const current = await api(`/api/v1/conversations/${conversationId}`);
      const runs = current.json.runs as Array<Record<string, unknown>>;
      return runs.length ? runs[0] : false;
    }, 15000);
    const done = await waitRun(String(intentRun.id), ["SUCCEEDED", "FAILED"]);
    expect((done.run as Record<string, unknown>).status).toBe("SUCCEEDED");
  }, 30000);

  it("downloads and extracts a local WPS file attachment before creating the agent run", async () => {
    const sendEvent = async (payload: Record<string, unknown>, nonce: string) => {
      const time = String(Math.floor(Date.now() / 1000));
      const encryptedData = encryptWpsEvent(JSON.stringify(payload), nonce, testAppSecret);
      const signature = signWpsEvent({ appId: "app_demo_wps", topic: "kso.app_chat.message", nonce, time, encryptedData, appKey: testAppSecret });
      return request("/webhooks/wps/event", {
        method: "POST",
        body: { topic: "kso.app_chat.message", operation: "create", time: Number(time), nonce, encrypted_data: encryptedData, signature },
      });
    };
    const filePayload = {
      chat: { id: "chat_local_file_e2e", type: "p2p" },
      company_id: "company_e2e",
      message: {
        id: "wps_msg_local_e2e",
        type: "file",
        content: { file: { type: "local", local: { name: "本地总结.docx", size: 321, storage_key: "local_key_stub" } } },
      },
      send_time: Date.now(),
      sender: { id: "u_local", type: "user" },
    };
    const response = await sendEvent(filePayload, "localmonce16abcd");
    expect(response.status).toBe(200);
    const detail = await waitFor(async () => {
      const conversations = await api("/api/v1/conversations?user_id=u_local");
      const items = conversations.json.items as Array<Record<string, unknown>> | undefined;
      if (!items?.length) return false;
      const result = await api(`/api/v1/conversations/${String(items[0].id)}`);
      const messages = result.json.messages as Array<Record<string, unknown>>;
      return messages.length ? result.json : false;
    }, 20000);
    const message = (detail.messages as Array<Record<string, unknown>>)[0];
    expect(String(message.content)).toContain("本地总结.docx");
    expect(String(message.content)).toContain("本地文档内容：护苗行动保护孩子");
    const attachments = message.attachments as Array<Record<string, unknown>>;
    expect(attachments[0].resolved).toBe(true);
    expect(String(attachments[0].content_ref)).toMatch(/^s3:\/\//);
    expect(String(attachments[0].storage_ref)).toMatch(/^s3:\/\//);

    const promptMessages = await waitFor(async () => {
      const current = await api(`/api/v1/conversations/${String((detail.conversation as Record<string, unknown>).id)}`);
      const messages = current.json.messages as Array<Record<string, unknown>>;
      return messages.some((item) => String(item.content).includes("请问您希望我如何处理")) ? messages : false;
    }, 10000);
    expect(promptMessages.some((item) => String(item.content).includes("已收到文件：本地总结.docx"))).toBe(true);
    expect(((await api(`/api/v1/conversations/${String((detail.conversation as Record<string, unknown>).id)}`)).json.runs as unknown[]).length).toBe(0);

    const intentPayload = {
      chat: { id: "chat_local_file_e2e", type: "p2p" },
      company_id: "company_e2e",
      message: { id: "wps_msg_local_intent_e2e", type: "text", content: { text: { content: "请总结这个文档" } } },
      send_time: Date.now(),
      sender: { id: "u_local", type: "user" },
    };
    const intentResponse = await sendEvent(intentPayload, "localintent16abcd");
    expect(intentResponse.status).toBe(200);
    const intentRun = await waitFor(async () => {
      const current = await api(`/api/v1/conversations/${String((detail.conversation as Record<string, unknown>).id)}`);
      const runs = current.json.runs as Array<Record<string, unknown>>;
      return runs.length ? runs[0] : false;
    }, 15000);
    const done = await waitRun(String(intentRun.id), ["SUCCEEDED", "FAILED"]);
    expect((done.run as Record<string, unknown>).status).toBe("SUCCEEDED");
  }, 30000);

  it("receives a WPS rich_text message mentioning an online document", async () => {
    const nonce = "richdocnonce16aa";
    const time = String(Math.floor(Date.now() / 1000));
    const richPayload = {
      chat: { id: "chat_richdoc_e2e", type: "p2p" },
      company_id: "company_e2e",
      message: {
        id: "wps_msg_richdoc_e2e",
        type: "rich_text",
        content: {
          text: null,
          rich_text: {
            elements: [
              {
                alt_text: "",
                elements: [
                  {
                    alt_text: "",
                    doc_content: {
                      file: { id: "file_stub_1", link_id: "link_stub", link_url: "https://www.kdocs.cn/l/link_stub" },
                      text: "标准格式（衣董）",
                    },
                    indent: 0,
                    index: 0,
                    type: "doc",
                  },
                ],
                indent: 0,
                index: 0,
                type: "nl",
              },
              {
                alt_text: "",
                elements: [
                  { alt_text: "", indent: 0, index: 0, text_content: { content: " 分析一下这个文件" }, type: "text" },
                ],
                indent: 0,
                index: 0,
                type: "nl",
              },
            ],
          },
        },
      },
      send_time: Number(time) * 1000,
      sender: { id: "u_richdoc", type: "user" },
    };
    const encryptedData = encryptWpsEvent(JSON.stringify(richPayload), nonce, testAppSecret);
    const signature = signWpsEvent({ appId: "app_demo_wps", topic: "kso.app_chat.message", nonce, time, encryptedData, appKey: testAppSecret });
    const response = await request("/webhooks/wps/event", {
      method: "POST",
      body: { topic: "kso.app_chat.message", operation: "create", time: Number(time), nonce, encrypted_data: encryptedData, signature },
    });
    expect(response.status).toBe(200);
    expect(response.json.ok).toBe(true);
    const detail = await waitFor(async () => {
      const conversations = await api("/api/v1/conversations?user_id=u_richdoc");
      const items = conversations.json.items as Array<Record<string, unknown>> | undefined;
      if (!items?.length) return false;
      const result = await api(`/api/v1/conversations/${String(items[0].id)}`);
      const messages = result.json.messages as Array<Record<string, unknown>>;
      return messages.length ? result.json : false;
    }, 20000);
    const message = (detail.messages as Array<Record<string, unknown>>)[0];
    expect(String(message.content)).toContain("标准格式（衣董）");
    expect(String(message.content)).toContain("分析一下这个文件");
    expect(String(message.content)).toContain("审查结论：通过");
    const attachments = message.attachments as Array<Record<string, unknown>>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].name).toBe("测试文档.docx");
    expect(attachments[0].link_id).toBe("link_stub");
  }, 30000);

  it("manages multiple apps and bots with isolated credentials, webhook routing and per-bot releases", async () => {
    const tempApp = await api("/api/v1/apps", {
      method: "POST",
      body: {
        app_id: "app_temp",
        name: "临时应用",
        callback_url: "https://example.test/webhooks/wps/apps/app_temp/event",
        scopes: ["kso.chat_message.readwrite"],
        app_secret: "temp_secret_value",
        encrypt_key: "temp_encrypt_key",
      },
    });
    expect(tempApp.status).toBe(200);
    expect(tempApp.json.name).toBe("nico");
    expect((tempApp.json.bot as Record<string, unknown>).default_agent_id).toBe("agent_main");
    const tempAppUpdated = await api(`/api/v1/apps/${String(tempApp.json.id)}`, {
      method: "PUT",
      headers: { "If-Match": `"${String(tempApp.json.etag)}"` },
      body: { default_agent_id: "agent_main", bot_config: { reply_style: "balanced", card_template: "compact" }, status: "DISABLED" },
    });
    expect(tempAppUpdated.status).toBe(200);
    expect(tempAppUpdated.json.status).toBe("DISABLED");
    expect((tempAppUpdated.json.bot as Record<string, unknown>).config).toMatchObject({ reply_style: "balanced", card_template: "compact" });
    const staleUpdate = await api(`/api/v1/apps/${String(tempApp.json.id)}`, {
      method: "PUT",
      headers: { "If-Match": `"${String(tempApp.json.etag)}"` },
      body: { status: "ACTIVE" },
    });
    expect(staleUpdate.status).toBe(409);
    const deleteApp = await api(`/api/v1/apps/${String(tempApp.json.id)}`, { method: "DELETE" });
    expect(deleteApp.status).toBe(200);

    const secondApp = await api("/api/v1/apps", {
      method: "POST",
      body: {
        app_id: "app_second",
        name: "第二应用",
        callback_url: "https://example.test/webhooks/wps/apps/app_second/event",
        scopes: ["kso.chat_message.readwrite"],
        app_secret: "second_app_secret",
        encrypt_key: "second_encrypt_key",
      },
    });
    expect(secondApp.status).toBe(200);
    expect(secondApp.json.secret_configured).toBe(true);
    expect(JSON.stringify(secondApp.data)).not.toContain("second_app_secret");
    expect(secondApp.json.name).toBe("nico");
    const appRef = String(secondApp.json.id);
    const manualRename = await api(`/api/v1/apps/${appRef}`, {
      method: "PUT",
      headers: { "If-Match": `"${String(secondApp.json.etag)}"` },
      body: { name: "手动改名" },
    });
    expect(manualRename.status).toBe(200);
    const connectionCheck = await api(`/api/v1/apps/${appRef}/test-connection`, { method: "POST" });
    expect(connectionCheck.status).toBe(200);
    expect(connectionCheck.json.name_synced).toBe(true);
    expect(connectionCheck.json.synced_name).toBe("nico");
    expect((connectionCheck.json.profile as Record<string, unknown>).name).toBe("nico");
    const resyncedApp = await api(`/api/v1/apps/${appRef}`);
    expect(resyncedApp.json.name).toBe("nico");
    const secondAppUpdated = await api(`/api/v1/apps/${appRef}`, {
      method: "PUT",
      headers: { "If-Match": `"${String(resyncedApp.json.etag)}"` },
      body: { default_agent_id: "agent_main", bot_config: { reply_style: "balanced" } },
    });
    expect(secondAppUpdated.status).toBe(200);
    expect((secondAppUpdated.json.bot as Record<string, unknown>).config).toMatchObject({ reply_style: "balanced" });

    const apps = await api("/api/v1/apps");
    expect((apps.json.items as Array<Record<string, unknown>>).length).toBe(2);
    const deployment = await api("/api/v1/deployment");
    expect(deployment.json.apps_count).toBe(2);
    expect(deployment.json.bots_count).toBe(2);

    const nonce = "fedcba0987654321";
    const time = String(Math.floor(Date.now() / 1000));
    const payload = {
      chat: { id: "chat_second", type: "p2p" },
      company_id: "company_e2e",
      message: { id: "wps_msg_second", type: "text", content: { text: { content: "第二应用消息" } } },
      send_time: Number(time) * 1000,
      sender: { id: "u_second", type: "user" },
    };
    const encrypted = encryptWpsEvent(JSON.stringify(payload), nonce, "second_app_secret");
    const signature = signWpsEvent({ appId: "app_second", topic: "kso.app_chat.message", nonce, time, encryptedData: encrypted, appKey: "second_app_secret" });
    const badSignature = await request("/webhooks/wps/apps/app_second/event", {
      method: "POST",
      body: { topic: "kso.app_chat.message", operation: "create", time: Number(time), nonce, encrypted_data: encrypted, signature: "invalid" },
    });
    expect(badSignature.status).toBe(401);
    const eventResponse = await request("/webhooks/wps/apps/app_second/event", {
      method: "POST",
      body: { topic: "kso.app_chat.message", operation: "create", time: Number(time), nonce, encrypted_data: encrypted, signature },
    });
    expect(eventResponse.status).toBe(200);
    expect(eventResponse.json.ok).toBe(true);
    const conversation = await waitFor(async () => {
      const result = await api("/api/v1/conversations?user_id=u_second");
      const items = result.json.items as Array<Record<string, unknown>> | undefined;
      return items?.find((item) => item.chat_id === "chat_second");
    }, 15000);
    expect(conversation.app_id).toBe("app_second");
    expect(conversation.bot_id).toBe("app_second");

    const release = await api("/api/v1/config-releases", {
      method: "POST",
      body: { agent_version_id: "ver_1", app_ref: appRef, notes: "second app release" },
    });
    expect(release.status).toBe(200);
    expect(release.json.app_ref).toBe(appRef);
    expect(release.json.app_id).toBe("app_second");
    const activate = await api(`/api/v1/config-releases/${String(release.json.id)}/activate`, { method: "POST" });
    expect(activate.status).toBe(200);
    const afterDeploy = await api("/api/v1/deployment");
    const appDeployment = (afterDeploy.json.bot_deployments as Array<Record<string, unknown>>).find((bot) => bot.app_ref === appRef);
    expect(appDeployment?.active_release_id).toBe(release.json.id);

    const deleteWithHistory = await api(`/api/v1/apps/${appRef}`, { method: "DELETE" });
    expect(deleteWithHistory.status).toBe(409);
    expect(deleteWithHistory.json.code).toBe("APP_HAS_CONVERSATIONS");
  }, 30000);

  it("creates and deletes unused agents while protecting agents bound to apps", async () => {
    const created = await api("/api/v1/agents", {
      method: "POST",
      body: { name: "文档审查助手", description: "用于审查文档" },
    });
    expect(created.status).toBe(200);
    expect(created.json.name).toBe("文档审查助手");
    expect(created.json.active_version.version).toBe(1);
    expect(String(created.json.id)).toMatch(/^agent/);

    const detail = await api(`/api/v1/agents/${String(created.json.id)}`);
    expect(detail.status).toBe(200);
    expect((detail.json.versions as Array<Record<string, unknown>>).length).toBe(1);
    const versionDetail = await api(`/api/v1/agents/${String(created.json.id)}/versions/${String(created.json.active_version.id)}`);
    expect(versionDetail.status).toBe(200);
    const policy = versionDetail.json.tool_policy as Record<string, unknown>;
    expect(policy.allowlist as string[]).toContain("wps_calendar_list");

    const deleteBound = await api("/api/v1/agents/agent_main", { method: "DELETE" });
    expect(deleteBound.status).toBe(409);
    expect(deleteBound.json.code).toBe("AGENT_IN_USE");

    const deleted = await api(`/api/v1/agents/${String(created.json.id)}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    expect(deleted.json.ok).toBe(true);
    const missing = await api(`/api/v1/agents/${String(created.json.id)}`);
    expect(missing.status).toBe(404);
  });

  it("edits model routes and applies route max_tokens to real model requests", async () => {
    const routeSecret = "sk-route-test-secret-123456";
    const created = await api("/api/v1/model-routes", {
      method: "POST",
      body: {
        name: "editable-route-test",
        provider: "openai-compatible",
        model: "stub-model",
        base_url: "",
        status: "ACTIVE",
        api_key: routeSecret,
        limits: { max_tokens: 8192, timeout_ms: 60000, max_concurrency: 5 },
      },
    });
    expect(created.status).toBe(200);
    const routeId = String(created.json.id);
    expect(created.json.limits).toMatchObject({ max_tokens: 8192, timeout_ms: 60000, max_concurrency: 5 });
    expect(created.json.has_api_key).toBe(true);
    expect(String(created.json.api_key_fingerprint)).toMatch(/^••••/);
    expect(JSON.stringify(created.json)).not.toContain(routeSecret);
    expect(created.json.api_key_ref).toBeUndefined();
    const secretName = `model_route_${routeId}_api_key`;
    const secretsAfterCreate = await api("/api/v1/secrets");
    expect((secretsAfterCreate.json.items as Array<Record<string, unknown>>).some((item) => item.name === secretName)).toBe(true);

    const patched = await api(`/api/v1/model-routes/${routeId}`, {
      method: "PATCH",
      body: { model: "stub-model-v2", limits: { max_tokens: 65536, timeout_ms: 120000, max_concurrency: 50 } },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.model).toBe("stub-model-v2");
    expect(patched.json.limits).toMatchObject({ max_tokens: 65536, timeout_ms: 120000, max_concurrency: 50 });
    expect(patched.json.has_api_key).toBe(true);

    const cleared = await api(`/api/v1/model-routes/${routeId}`, { method: "PATCH", body: { clear_api_key: true } });
    expect(cleared.status).toBe(200);
    expect(cleared.json.has_api_key).toBe(false);
    const secretsAfterClear = await api("/api/v1/secrets");
    expect((secretsAfterClear.json.items as Array<Record<string, unknown>>).some((item) => item.name === secretName)).toBe(false);

    const keyedAgain = await api(`/api/v1/model-routes/${routeId}`, { method: "PATCH", body: { api_key: "sk-route-rotated-secret-789012" } });
    expect(keyedAgain.status).toBe(200);
    expect(keyedAgain.json.has_api_key).toBe(true);

    const invalid = await api(`/api/v1/model-routes/${routeId}`, {
      method: "PATCH",
      body: { limits: { max_tokens: 1 } },
    });
    expect(invalid.status).toBe(422);
    expect(invalid.json.code).toBe("INVALID_MODEL_LIMITS");

    const deleted = await api(`/api/v1/model-routes/${routeId}`, { method: "DELETE" });
    expect(deleted.status).toBe(200);
    const secretsAfterDelete = await api("/api/v1/secrets");
    expect((secretsAfterDelete.json.items as Array<Record<string, unknown>>).some((item) => item.name === secretName)).toBe(false);

    const routes = await api("/api/v1/model-routes");
    const main = (routes.json.items as Array<Record<string, unknown>>).find((item) => item.id === "route_main");
    expect(main).toBeTruthy();
    const originalLimits = main?.limits as Record<string, unknown>;
    try {
      const updatedMain = await api("/api/v1/model-routes/route_main", {
        method: "PATCH",
        body: { limits: { ...originalLimits, max_tokens: 65536, timeout_ms: 90000, max_concurrency: 17 } },
      });
      expect(updatedMain.status).toBe(200);
      lastModelMaxTokens = undefined;
      const sim = await api("/api/v1/dev/simulate-message", {
        method: "POST",
        body: { text: "帮我看看最近的日历", user_id: "u_model_limit", chat_id: "chat_model_limit" },
      });
      expect(sim.status).toBe(200);
      const done = await waitRun(String(sim.json.run_id), ["SUCCEEDED", "FAILED"], 20000);
      expect((done.run as Record<string, unknown>).status).toBe("SUCCEEDED");
      expect(lastModelMaxTokens).toBe(65536);
    } finally {
      await api("/api/v1/model-routes/route_main", { method: "PATCH", body: { limits: originalLimits } });
    }
  }, 40000);

  it("enforces RBAC for non-admin roles", async () => {
    const auditor = await login("auditor@wps.local");
    const forbidden = await request("/api/v1/config-releases", {
      method: "POST",
      cookie: auditor.cookie,
      csrf: auditor.csrf,
      body: { agent_version_id: "ver_1" },
    });
    expect(forbidden.status).toBe(403);
    expect(forbidden.json.code).toBe("FORBIDDEN");
    const read = await request("/api/v1/audit-logs", { cookie: auditor.cookie });
    expect(read.status).toBe(200);
  });
});

describe("pure helpers", () => {
  it("canonical JSON is stable regardless of key order", () => {
    const a = parameterHash({ b: 1, a: { y: 2, x: 1 } });
    const b = parameterHash({ a: { x: 1, y: 2 }, b: 1 });
    expect(a).toBe(b);
    expect(canonicalJson({ b: 1, a: 2 })).toBe('{"a":2,"b":1}');
  });
});
