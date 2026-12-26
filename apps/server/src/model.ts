import { randomUUID } from "node:crypto";
import { streamSimple } from "@earendil-works/pi-ai/api/openai-completions";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AssistantMessage, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { env } from "./env.js";
import { acquireSemaphore, releaseSemaphore } from "./redis.js";
import { getSecretSync } from "./vault.js";

function modelApiKey(route?: ModelRouteRow): string {
  const ref = typeof route?.api_key_ref === "string" ? route.api_key_ref.trim() : "";
  if (ref) {
    const scoped = getSecretSync(ref);
    if (scoped) return scoped;
  }
  return getSecretSync("model_api_key") || env.model.apiKey;
}

export interface ModelRouteRow {
  id?: unknown;
  name?: unknown;
  provider?: unknown;
  model?: unknown;
  base_url?: unknown;
  limits?: unknown;
  api_key_ref?: unknown;
}

export interface ModelRouteLimits {
  maxTokens: number;
  timeoutMs: number;
  maxConcurrency: number;
  contextWindow: number;
}

function asPositiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return Math.round(parsed);
}

function rawLimits(route: ModelRouteRow): Record<string, unknown> {
  if (route.limits && typeof route.limits === "object" && !Array.isArray(route.limits)) {
    return route.limits as Record<string, unknown>;
  }
  if (typeof route.limits === "string") {
    try {
      const parsed = JSON.parse(route.limits) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      // Ignore malformed limits and fall back to defaults.
    }
  }
  return {};
}

export function resolveModelLimits(route: ModelRouteRow): ModelRouteLimits {
  const limits = rawLimits(route);
  const maxTokens = asPositiveInt(limits.max_tokens) ?? env.model.maxTokens;
  const timeoutMs = asPositiveInt(limits.timeout_ms) ?? 60_000;
  const maxConcurrency = asPositiveInt(limits.max_concurrency) ?? 20;
  const contextWindow = asPositiveInt(limits.context_window) ?? env.model.contextWindow;
  return {
    maxTokens: Math.max(1, maxTokens),
    timeoutMs: Math.max(1000, timeoutMs),
    maxConcurrency: Math.max(1, maxConcurrency),
    contextWindow: Math.max(1024, contextWindow),
  };
}

export function resolveModel(route: ModelRouteRow): Model<"openai-completions"> {
  const limits = resolveModelLimits(route);
  const baseUrl = typeof route.base_url === "string" && route.base_url.trim()
    ? route.base_url.trim()
    : env.model.baseUrl;
  const routeModel = typeof route.model === "string" ? route.model.trim() : "";
  const id = routeModel && routeModel !== "unconfigured" ? routeModel : env.model.name;
  const provider = typeof route.provider === "string" && route.provider.trim()
    ? route.provider.trim()
    : env.model.provider;
  if (!baseUrl) throw new Error("MODEL_BASE_URL 未配置：无法调用真实模型网关");
  if (!id) throw new Error("MODEL_NAME 未配置：无法确定模型名称");
  if (!modelApiKey(route)) throw new Error("MODEL_API_KEY 未配置：无法调用真实模型网关");
  return {
    id,
    name: id,
    api: "openai-completions",
    provider,
    baseUrl,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
  };
}

function routeKey(route: ModelRouteRow): string {
  const id = typeof route.id === "string" && route.id.trim()
    ? route.id.trim()
    : typeof route.name === "string" && route.name.trim()
      ? route.name.trim()
      : typeof route.model === "string" && route.model.trim()
        ? route.model.trim()
        : "default";
  return id.replace(/[^a-zA-Z0-9._-]/g, "_");
}

function errorMessage(model: Model<"openai-completions">, message: string): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage: message,
    timestamp: Date.now(),
  };
}

export function createStreamFn(route: ModelRouteRow) {
  const model = resolveModel(route);
  const limits = resolveModelLimits(route);
  const key = `wps-agent:model:concurrency:${routeKey(route)}`;
  return (overrideModel: Model<string>, context: TranscriptContext, options?: SimpleStreamOptions): AssistantMessageEventStream => {
    const baseUrl = overrideModel.baseUrl || model.baseUrl;
    const effectiveModel: Model<"openai-completions"> = {
      ...model,
      baseUrl,
      id: overrideModel.id || model.id,
      maxTokens: model.maxTokens,
      contextWindow: model.contextWindow,
    };
    const call = () => streamSimple(effectiveModel, context, {
      ...options,
      maxTokens: options?.maxTokens ?? limits.maxTokens,
      timeoutMs: limits.timeoutMs,
      apiKey: modelApiKey(route),
    });
    if (limits.maxConcurrency <= 0) return call();
    const out = new AssistantMessageEventStream();
    void (async () => {
      const token = `${process.pid}-${randomUUID()}`;
      const leaseMs = Math.max(limits.timeoutMs + 60_000, 180_000);
      const slot = await acquireSemaphore(key, limits.maxConcurrency, token, leaseMs, limits.timeoutMs);
      if (slot === "timeout") {
        const failed = errorMessage(model, `模型并发已达上限（${limits.maxConcurrency}），请稍后重试`);
        out.push({ type: "error", reason: "error", error: failed });
        out.end(failed);
        return;
      }
      try {
        const inner = call();
        for await (const event of inner) out.push(event);
        out.end(await inner.result());
      } catch (error) {
        const failed = errorMessage(model, error instanceof Error ? error.message : String(error));
        out.push({ type: "error", reason: "error", error: failed });
        out.end(failed);
      } finally {
        if (slot === "acquired") await releaseSemaphore(key, token);
      }
    })();
    return out;
  };
}

export async function modelHealth(route?: ModelRouteRow): Promise<{ ok: boolean; latency_ms: number; detail: string }> {
  const started = Date.now();
  const baseUrl = route && typeof route.base_url === "string" && route.base_url.trim()
    ? route.base_url.trim()
    : env.model.baseUrl;
  if (!baseUrl) {
    return { ok: false, latency_ms: 0, detail: "MODEL_BASE_URL 未配置" };
  }
  try {
    const url = `${baseUrl.replace(/\/$/, "")}/models`;
    const apiKey = modelApiKey(route);
    const response = await fetch(url, {
      headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
      signal: AbortSignal.timeout(3000),
    });
    return { ok: response.ok, latency_ms: Date.now() - started, detail: `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, latency_ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
  }
}
