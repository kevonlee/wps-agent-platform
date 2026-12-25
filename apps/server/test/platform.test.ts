import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encryptWpsEvent, signWpsEvent } from "../src/security.js";
import { canonicalJson, parameterHash } from "../src/catalog.js";

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(serverDir, "../..");
const port = 3107;
const baseUrl = `http://127.0.0.1:${port}`;

let child: ChildProcess | undefined;
let dataDir = "";
let session = { cookie: "", csrf: "" };

interface RequestOptions {
  method?: string;
  body?: unknown;
  cookie?: string;
  csrf?: string;
  headers?: Record<string, string>;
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

async function waitFor<T>(fn: () => Promise<T | undefined | false>, timeoutMs = 12000): Promise<T> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const value = await fn();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error("waitFor timeout");
}

async function waitRun(runId: string, statuses: string[], timeoutMs = 12000): Promise<Record<string, unknown>> {
  return waitFor(async () => {
    const result = await api(`/api/v1/runs/${runId}`);
    const run = result.json.run as Record<string, unknown> | undefined;
    if (run && statuses.includes(String(run.status))) return result.json;
    return false;
  }, timeoutMs);
}

beforeAll(async () => {
  dataDir = mkdtempSync(path.join(os.tmpdir(), "wps-agent-test-"));
  const tsxBin = path.join(repoRoot, "node_modules", ".bin", "tsx");
  child = spawn(tsxBin, ["src/index.ts"], {
    cwd: serverDir,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: "127.0.0.1",
      DATA_DIR: dataDir,
      NODE_ENV: "test",
      WPS_ALLOW_UNSIGNED: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => {
    const text = String(chunk);
    if (!text.includes("ExperimentalWarning")) process.stderr.write(`[test-server] ${text}`);
  });
  await waitFor(async () => {
    try {
      const response = await fetch(`${baseUrl}/healthz`);
      return response.ok;
    } catch {
      return false;
    }
  }, 20000);
  const admin = await login("admin@wps.local");
  session = { cookie: admin.cookie, csrf: admin.csrf };
}, 30000);

afterAll(async () => {
  child?.kill("SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 300));
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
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

    const overview = await api("/api/v1/runtime/overview");
    expect(overview.status).toBe(200);
    expect(Array.isArray(overview.json.services)).toBe(true);

    const noCsrf = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "hi" }, csrf: "" });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.json.code).toBe("CSRF_FAILED");
  });

  it("runs a read-only Pi Agent conversation with calendar_list tool", async () => {
    const sim = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "帮我查一下今天的日程", user_id: "u_demo" } });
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
    const messages = await api(`/api/v1/conversations/${conversationId}/messages`);
    const rows = messages.json.items as Array<Record<string, unknown>>;
    expect(rows.some((message) => message.direction === "outbound")).toBe(true);
  });

  it("pauses write tool for approval and resumes after approval", async () => {
    const sim = await api("/api/v1/dev/simulate-message", { method: "POST", body: { text: "帮我新建一个明天上午10点的产品评审会议日程", user_id: "u_demo" } });
    expect(sim.status).toBe(200);
    const runId = String(sim.json.run_id);
    const waiting = await waitRun(runId, ["WAITING_APPROVAL", "FAILED"]);
    expect((waiting.run as Record<string, unknown>).status).toBe("WAITING_APPROVAL");
    const approvals = await api("/api/v1/approvals?status=PENDING");
    const pending = (approvals.json.items as Array<Record<string, unknown>>).find((approval) => approval.run_id === runId);
    expect(pending).toBeTruthy();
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
  });

  it("creates, validates, publishes, canaries, activates, and rolls back a release", async () => {
    const version = await api("/api/v1/agents/agent_main/versions", {
      method: "POST",
      body: {
        system_prompt: "你是测试 Agent，回答简洁。",
        model_route_id: "route-demo",
        allow_tools: ["wps_calendar_list", "wps_drive_file_list"],
        skill_ids: ["skill_meeting"],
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
  });

  it("verifies and decrypts signed WPS events and handles challenge", async () => {
    const challenge = await request("/webhooks/wps/challenge", { method: "POST", body: { challenge: "abc-123" } });
    expect(challenge.status).toBe(200);
    expect(challenge.json.challenge).toBe("abc-123");

    const nonce = "1234567890abcdef";
    const time = String(Math.floor(Date.now() / 1000));
    const eventPayload = {
      app_id: "app_demo_wps",
      bot_id: "bot_demo_assistant",
      type: "message.user",
      external_message_id: "wps_e2e_signed_1",
      conversation: { chat_id: "chat_e2e", chat_type: "single" },
      actor: { user_id: "u_e2e" },
      content: { text: "帮我查一下本周日程" },
    };
    const plain = JSON.stringify(eventPayload);
    const encryptedData = encryptWpsEvent(plain, nonce);
    const signature = signWpsEvent({ appId: "app_demo_wps", topic: "message.user", nonce, time, encryptedData });
    const response = await request("/webhooks/wps/event", {
      method: "POST",
      body: { app_id: "app_demo_wps", topic: "message.user", nonce, time, encrypted_data: encryptedData, signature },
    });
    expect(response.status).toBe(200);
    expect(response.json.ok).toBe(true);
    // wait for the async outbox → dispatcher → worker path to create a conversation/run for the signed event
    const conversation = await waitFor(async () => {
      const result = await api("/api/v1/conversations?user_id=u_e2e");
      const items = result.json.items as Array<Record<string, unknown>> | undefined;
      return items && items.length ? items[0] : false;
    }, 12000);
    expect(conversation.chat_id).toBe("chat_e2e");
  });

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
