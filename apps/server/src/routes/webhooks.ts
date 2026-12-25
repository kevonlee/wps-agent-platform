import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { env } from "../env.js";
import { decryptWpsEvent, sha256Hex, verifyKso1, verifyWpsEventSignature } from "../security.js";
import { ingestInboundEvent } from "../agent-runtime.js";
import { audit } from "../audit.js";
import { now } from "../db.js";

type JsonObject = Record<string, unknown>;

function asObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : {};
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function rawBodyOf(request: FastifyRequest): Buffer {
  if (request.rawBody) return request.rawBody;
  const body = request.body;
  if (typeof body === "string") return Buffer.from(body);
  return Buffer.from(JSON.stringify(body ?? {}));
}

function bodyObjectOf(request: FastifyRequest): JsonObject {
  const body = request.body;
  if (Buffer.isBuffer(body)) {
    try {
      return asObject(JSON.parse(body.toString("utf8")));
    } catch {
      return {};
    }
  }
  return asObject(body);
}

function eventFreshness(timeValue: unknown): boolean {
  if (typeof timeValue !== "string" && typeof timeValue !== "number") return true;
  const raw = String(timeValue);
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return true;
  const millis = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  return Math.abs(Date.now() - millis) <= 5 * 60 * 1000;
}

function normalizeMessageBody(body: JsonObject, source: string): JsonObject {
  const content = asObject(body.content);
  const conversation = asObject(body.conversation);
  const actor = asObject(body.actor);
  const text = asString(content.text) || asString(body.text) || asString(body.content);
  const userId = asString(actor.user_id) || asString(body.user_id) || asString(body.creator) || "u_demo";
  const chatId = asString(conversation.chat_id) || asString(body.chat_id) || asString(body.chatid) || `chat_${userId}`;
  return {
    app_id: asString(body.app_id) || env.appId,
    bot_id: asString(body.bot_id) || "bot_demo_assistant",
    source,
    type: asString(body.type) || "message.user",
    external_message_id: asString(body.external_message_id) || asString(body.message_id) || undefined,
    conversation: { chat_id: chatId, chat_type: asString(conversation.chat_type) || asString(body.chat_type) || "single" },
    actor: { user_id: userId, display_name: asString(actor.display_name) || userId },
    content: { text },
    occurred_at: asString(body.occurred_at) || now(),
  };
}

function verifyEventRequest(request: FastifyRequest, body: JsonObject): boolean {
  const encrypted = asString(body.encrypted_data);
  const signature = asString(body.signature);
  if (!encrypted && !signature) return env.allowUnsignedWebhook;
  const appId = asString(body.app_id) || env.appId;
  const topic = asString(body.topic);
  const nonce = asString(body.nonce);
  const time = body.time;
  if (!encrypted || !signature || !nonce || time === undefined) return false;
  if (!eventFreshness(time)) return false;
  return verifyWpsEventSignature({ appId, topic, nonce, time: String(time), encryptedData: encrypted, signature });
}

function decodeEventPayload(body: JsonObject): JsonObject {
  const encrypted = asString(body.encrypted_data);
  if (!encrypted) return body;
  const nonce = asString(body.nonce);
  const decrypted = decryptWpsEvent(encrypted, nonce);
  return asObject(JSON.parse(decrypted));
}

function verifyCardRequest(request: FastifyRequest): boolean {
  const signature = request.headers["x-kso-signature"];
  if (typeof signature !== "string" || !signature) return env.allowUnsignedWebhook;
  const ksoDate = request.headers["x-kso-date"];
  if (typeof ksoDate !== "string") return false;
  const contentType = request.headers["content-type"] ?? "application/json";
  const requestUri = request.url.split("?")[0] ?? request.url;
  return verifyKso1({
    method: request.method,
    requestUri,
    contentType,
    ksoDate,
    rawBody: rawBodyOf(request),
    signature,
  });
}

function eventIdFor(body: JsonObject, raw: Buffer): string {
  return asString(body.event_id) || asString(body.id) || `sha256:${sha256Hex(raw)}`;
}

export function registerWebhookRoutes(app: FastifyInstance): void {
  app.post("/webhooks/wps/challenge", async (request) => {
    const body = bodyObjectOf(request);
    const challenge = body.challenge ?? "";
    return { challenge };
  });

  app.post("/webhooks/wps/event", async (request, reply) => {
    const body = bodyObjectOf(request);
    const raw = rawBodyOf(request);
    if (body.challenge !== undefined) return { challenge: body.challenge };
    if (!verifyEventRequest(request, body)) {
      audit({ actorType: "wps", actorId: "unknown", action: "webhook.event.rejected", resourceType: "webhook", resourceId: "event", detail: { reason: "signature_or_time_invalid" } });
      return reply.code(401).send({ ok: false, error: "invalid signature or expired event" });
    }
    let payload: JsonObject;
    try {
      payload = decodeEventPayload(body);
    } catch {
      audit({ actorType: "wps", actorId: "unknown", action: "webhook.event.rejected", resourceType: "webhook", resourceId: "event", detail: { reason: "decrypt_failed" } });
      return reply.code(400).send({ ok: false, error: "decrypt failed" });
    }
    const normalized = normalizeMessageBody(payload, "event");
    const eventId = eventIdFor({ ...payload, event_id: payload.event_id ?? body.event_id }, raw);
    const result = ingestInboundEvent({
      appId: asString(normalized.app_id) || env.appId,
      botId: asString(normalized.bot_id) || "bot_demo_assistant",
      source: "event",
      type: asString(normalized.type, "message.user"),
      externalEventId: eventId,
      normalized,
      rawPayload: raw.toString("utf8"),
    });
    return reply.code(200).send({ ok: true, duplicate: result.duplicate });
  });

  app.post("/webhooks/wps/callback", async (request, reply) => {
    const body = bodyObjectOf(request);
    if (body.challenge !== undefined) return { challenge: body.challenge };
    if (!verifyCardRequest(request)) {
      audit({ actorType: "wps", actorId: "unknown", action: "webhook.card.rejected", resourceType: "webhook", resourceId: "callback", detail: { reason: "kso1_invalid" } });
      return reply.code(401).send({ ok: false, error: "invalid KSO-1 signature" });
    }
    const data = asObject(body.data);
    const callbackName = asString(body.callback_name) || asString(body.callback);
    const action = asObject(body.action);
    const approvalId = asString(data.approval_id) || asString(action.approval_id);
    const decisionRaw = asString(data.decision) || asString(action.decision);
    const decision = decisionRaw === "approve" || decisionRaw === "reject" ? decisionRaw : undefined;
    const actor = asObject(body.actor);
    const userId = asString(actor.user_id) || asString(body.user_id) || "u_admin";
    const raw = rawBodyOf(request);
    const externalId = asString(body.callback_id) || asString(body.event_id) || `sha256:${sha256Hex(raw)}`;
    if (approvalId && decision) {
      const normalized = {
        app_id: asString(body.app_id) || env.appId,
        bot_id: asString(body.bot_id) || "bot_demo_assistant",
        source: "card_callback",
        type: "card.action",
        actor: { user_id: userId },
        conversation: { chat_id: asString(body.chat_id) || `chat_${userId}`, chat_type: "single" },
        content: { approval_id: approvalId, decision, reason: asString(data.reason) || asString(action.reason), parameter_hash: asString(data.parameter_hash) || asString(action.parameter_hash) },
      };
      const result = ingestInboundEvent({ appId: env.appId, source: "card_callback", type: "card.action", externalEventId: externalId, normalized, rawPayload: raw.toString("utf8") });
      return reply.code(200).send({ ok: true, duplicate: result.duplicate, callback_name: callbackName || "approval_decision" });
    }
    audit({ actorType: "wps", actorId: userId, action: "webhook.card.received", resourceType: "webhook", resourceId: callbackName || externalId, detail: { body: Object.keys(body) } });
    return reply.code(200).send({ ok: true });
  });

  app.post("/webhooks/wps/bot", async (request, reply) => {
    const body = bodyObjectOf(request);
    const raw = rawBodyOf(request);
    if (body.challenge !== undefined) return { challenge: body.challenge };
    const signature = request.headers["x-wps-signature"];
    if (typeof signature !== "string" && !env.allowUnsignedWebhook) {
      return reply.code(401).send({ ok: false, error: "missing signature" });
    }
    if (typeof signature === "string") {
      const expected = createHash("sha256").update(raw).digest("hex");
      if (signature !== expected) return reply.code(401).send({ ok: false, error: "invalid signature" });
    }
    const normalized = normalizeMessageBody(body, "bot_callback");
    const eventId = asString(body.message_id) || asString(body.event_id) || `sha256:${sha256Hex(raw)}`;
    const result = ingestInboundEvent({
      appId: asString(normalized.app_id) || env.appId,
      botId: asString(normalized.bot_id) || "bot_demo_assistant",
      source: "bot_callback",
      type: asString(normalized.type, "message.user"),
      externalEventId: eventId,
      normalized,
      rawPayload: raw.toString("utf8"),
    });
    return reply.code(200).send({ ok: true, duplicate: result.duplicate });
  });
}
