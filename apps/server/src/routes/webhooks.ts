import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { env } from "../env.js";
import { decryptWpsEvent, sha256Hex, verifyKso1, verifyWpsEventSignature } from "../security.js";
import { ingestInboundEvent } from "../agent-runtime.js";
import { audit } from "../audit.js";
import { now } from "../db.js";
import { checkRateLimit } from "../redis.js";
import { getSecretSync } from "../vault.js";
import { getAppByWpsId, getAppRow, listActiveApps, resolveBotForApp } from "../app-service.js";
import { extractMessageAttachments } from "../attachments.js";

type JsonObject = Record<string, unknown>;
type Row = Record<string, unknown>;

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

function routeParams(request: FastifyRequest): { appId: string; botId: string } {
  const params = (request.params ?? {}) as { appId?: string; botId?: string };
  return { appId: asString(params.appId), botId: asString(params.botId) };
}

function eventFreshness(timeValue: unknown): boolean {
  if (typeof timeValue !== "string" && typeof timeValue !== "number") return true;
  const raw = String(timeValue);
  const numeric = Number(raw);
  if (!Number.isFinite(numeric)) return true;
  const millis = numeric < 10_000_000_000 ? numeric * 1000 : numeric;
  return Math.abs(Date.now() - millis) <= 5 * 60 * 1000;
}

function extractRichTextElement(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractRichTextElement).filter(Boolean).join("");
  const item = asObject(value);
  if (Array.isArray(item.elements)) return item.elements.map(extractRichTextElement).filter(Boolean).join("");
  const textContent = asObject(item.text_content);
  if (typeof textContent.content === "string") return textContent.content;
  const docContent = asObject(item.doc_content);
  if (typeof docContent.text === "string") return docContent.text;
  if (typeof item.text === "string") return item.text;
  if (item.content !== undefined) return extractMessageText(item.content);
  return "";
}

function extractMessageText(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(extractMessageText).filter(Boolean).join("");
  const obj = asObject(value);
  const richText = asObject(obj.rich_text);
  if (Array.isArray(richText.elements)) {
    const extracted = extractRichTextElement(richText.elements);
    if (extracted) return extracted;
  }
  if (typeof obj.content === "string") return obj.content;
  if (Array.isArray(obj.content)) {
    return obj.content
      .map((block) => {
        if (typeof block === "string") return block;
        const item = asObject(block);
        return asString(item.text) || extractMessageText(item);
      })
      .filter(Boolean)
      .join("");
  }
  if (obj.text !== undefined) {
    const nested = extractMessageText(obj.text);
    if (nested) return nested;
  }
  if (obj.content !== undefined) {
    const nested = extractMessageText(obj.content);
    if (nested) return nested;
  }
  return "";
}

function normalizeChatType(value: unknown): string {
  const raw = asString(value).toLowerCase();
  if (raw === "group" || raw === "group_chat") return "group";
  return "single";
}

function normalizeMessageBody(body: JsonObject, source: string, appRow: Row, botRow?: Row): JsonObject {
  const content = asObject(body.content);
  const conversation = asObject(body.conversation);
  const actor = asObject(body.actor);
  const chat = asObject(body.chat);
  const sender = asObject(body.sender);
  const message = asObject(body.message);
  const messageSender = asObject(message.sender);
  const text = extractMessageText(message.content) || extractMessageText(content) || asString(body.text) || asString(body.content);
  const attachments = extractMessageAttachments(body);
  const userId = asString(sender.id) || asString(actor.user_id) || asString(body.sender_id) || asString(body.user_id) || asString(body.creator) || "unknown";
  const chatId = asString(chat.id) || asString(conversation.chat_id) || asString(body.chat_id) || asString(body.chatid) || `chat_${userId}`;
  const chatType = normalizeChatType(chat.type || conversation.chat_type || body.chat_type);
  const messageId = asString(message.id) || asString(body.external_message_id) || asString(body.message_id);
  const displayName = asString(actor.display_name)
    || asString(actor.name)
    || asString(sender.display_name)
    || asString(sender.name)
    || asString(sender.nickname)
    || asString(sender.user_name)
    || asString(messageSender.display_name)
    || asString(messageSender.name)
    || asString(body.sender_name)
    || asString(body.user_name)
    || userId;
  return {
    app_id: asString(appRow.app_id),
    bot_id: asString(botRow?.bot_id) || asString(body.bot_id) || undefined,
    source,
    type: asString(body.type) || "message.user",
    external_message_id: messageId || undefined,
    conversation: { chat_id: chatId, chat_type: chatType },
    actor: { user_id: userId, display_name: displayName },
    content: { text, attachments },
    occurred_at: asString(body.occurred_at) || now(),
  };
}

async function resolveExplicitApp(request: FastifyRequest, body: JsonObject): Promise<Row | undefined> {
  const { appId: routeAppId } = routeParams(request);
  if (routeAppId) {
    return (await getAppByWpsId(routeAppId)) ?? getAppRow(routeAppId);
  }
  const bodyAppId = asString(body.app_id);
  if (bodyAppId) {
    return (await getAppByWpsId(bodyAppId)) ?? getAppRow(bodyAppId);
  }
  return undefined;
}

async function resolveSingleActiveApp(): Promise<Row | undefined> {
  const active = await listActiveApps();
  if (active.length === 1) return active[0];
  return undefined;
}

async function resolveEventApp(request: FastifyRequest, body: JsonObject): Promise<Row | undefined> {
  const { appId: routeAppId } = routeParams(request);
  const bodyAppId = asString(body.app_id);
  if (routeAppId || bodyAppId) return resolveExplicitApp(request, body);
  const active = await listActiveApps();
  const signature = asString(body.signature);
  const encrypted = asString(body.encrypted_data);
  if (signature && encrypted) {
    const topic = asString(body.topic);
    const nonce = asString(body.nonce);
    const time = body.time === undefined ? "" : String(body.time);
    for (const appRow of active) {
      if (verifyWpsEventSignature({
        appId: asString(appRow.app_id),
        topic,
        nonce,
        time,
        encryptedData: encrypted,
        signature,
        appKey: getSecretSync(asString(appRow.secret_ref)),
      })) return appRow;
    }
  }
  return resolveSingleActiveApp();
}

function verifyEventRequest(body: JsonObject, appRow: Row): boolean {
  const encrypted = asString(body.encrypted_data);
  const signature = asString(body.signature);
  if (!encrypted && !signature) return env.allowUnsignedWebhook;
  const bodyAppId = asString(body.app_id);
  if (bodyAppId && bodyAppId !== asString(appRow.app_id)) return false;
  const topic = asString(body.topic);
  const nonce = asString(body.nonce);
  const time = body.time;
  if (!encrypted || !signature || !nonce || time === undefined) return false;
  if (!eventFreshness(time)) return false;
  return verifyWpsEventSignature({
    appId: asString(appRow.app_id),
    topic,
    nonce,
    time: String(time),
    encryptedData: encrypted,
    signature,
    appKey: getSecretSync(asString(appRow.secret_ref)),
  });
}

function decodeEventPayload(body: JsonObject, appRow: Row): JsonObject {
  const encrypted = asString(body.encrypted_data);
  if (!encrypted) return body;
  const nonce = asString(body.nonce);
  const decrypted = decryptWpsEvent(encrypted, nonce, getSecretSync(asString(appRow.secret_ref)));
  return asObject(JSON.parse(decrypted));
}

function ksoAccessKey(request: FastifyRequest): string {
  const authorization = request.headers["x-kso-authorization"];
  if (typeof authorization !== "string") return "";
  return authorization.replace(/^KSO-1\s+/i, "").split(":")[0]?.trim() ?? "";
}

async function resolveCardApp(request: FastifyRequest, body: JsonObject): Promise<Row | undefined> {
  const explicit = await resolveExplicitApp(request, body);
  if (explicit) return explicit;
  const accessKey = ksoAccessKey(request);
  if (accessKey) {
    const byAccessKey = await getAppByWpsId(accessKey);
    if (byAccessKey) return byAccessKey;
  }
  return resolveSingleActiveApp();
}

function verifyCardRequest(request: FastifyRequest, body: JsonObject, appRow: Row): boolean {
  const authorization = request.headers["x-kso-authorization"];
  if (typeof authorization !== "string" || !authorization) return env.allowUnsignedWebhook;
  const ksoDate = request.headers["x-kso-date"];
  if (typeof ksoDate !== "string") return false;
  const contentType = request.headers["content-type"] ?? "application/json";
  const requestUri = request.url;
  const secretKey = getSecretSync(asString(appRow.encrypt_key_ref));
  if (!secretKey) return false;
  return verifyKso1({
    method: request.method,
    requestUri,
    contentType,
    ksoDate,
    rawBody: rawBodyOf(request),
    authorization,
    appId: asString(appRow.app_id),
    secretKey,
  });
}

function challengeOf(request: FastifyRequest, body: JsonObject): string | undefined {
  if (body.challenge !== undefined) return String(body.challenge);
  const query = request.query as Record<string, unknown> | undefined;
  if (query && query.challenge !== undefined) return String(query.challenge);
  return undefined;
}

function eventIdFor(body: JsonObject, raw: Buffer): string {
  return asString(body.event_id) || asString(body.id) || `sha256:${sha256Hex(raw)}`;
}

async function allowWebhookRate(request: FastifyRequest): Promise<boolean> {
  try {
    const result = await checkRateLimit(`wps-agent:rate:webhook:${request.ip}`, 300, 60);
    return result.allowed;
  } catch {
    return true;
  }
}

async function handleEventWebhook(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const body = bodyObjectOf(request);
  const challenge = challengeOf(request, body);
  if (challenge !== undefined) return { challenge };
  if (!(await allowWebhookRate(request))) return reply.code(429).send({ ok: false, error: "rate limit exceeded" });
  const raw = rawBodyOf(request);
  const appRow = await resolveEventApp(request, body);
  if (!appRow || asString(appRow.status, "ACTIVE") !== "ACTIVE") {
    await audit({ actorType: "wps", actorId: "unknown", action: "webhook.event.rejected", resourceType: "webhook", resourceId: "event", detail: { reason: "app_not_resolved_or_inactive", app_id: asString(appRow?.app_id) } });
    return reply.code(401).send({ ok: false, error: "app not found or inactive" });
  }
  if (!verifyEventRequest(body, appRow)) {
    await audit({ actorType: "wps", actorId: asString(appRow.app_id), action: "webhook.event.rejected", resourceType: "webhook", resourceId: "event", detail: { reason: "signature_or_time_invalid", app_id: asString(appRow.app_id) } });
    return reply.code(401).send({ ok: false, error: "invalid signature or expired event" });
  }
  let payload: JsonObject;
  try {
    payload = decodeEventPayload(body, appRow);
  } catch {
    await audit({ actorType: "wps", actorId: asString(appRow.app_id), action: "webhook.event.rejected", resourceType: "webhook", resourceId: "event", detail: { reason: "decrypt_failed", app_id: asString(appRow.app_id) } });
    return reply.code(400).send({ ok: false, error: "decrypt failed" });
  }
  const topic = asString(body.topic);
  const operation = asString(body.operation);
  if (topic !== "kso.app_chat.message" || (operation && operation !== "create")) {
    await audit({ actorType: "wps", actorId: asString(appRow.app_id), action: "webhook.event.ignored", resourceType: "event", resourceId: `${topic}:${operation}`, detail: { topic, operation, app_id: asString(appRow.app_id) } });
    return reply.code(200).send({ ok: true, ignored: true });
  }
  const botRow = await resolveBotForApp(appRow);
  if (!botRow) {
    await audit({ actorType: "wps", actorId: asString(appRow.app_id), action: "webhook.event.ignored", resourceType: "event", resourceId: eventIdFor(payload, raw), detail: { reason: "no_active_bot", app_id: asString(appRow.app_id) } });
    return reply.code(200).send({ ok: true, ignored: true, reason: "no_active_bot" });
  }
  const normalized = normalizeMessageBody(payload, "event", appRow, botRow);
  const messageId = asString(normalized.external_message_id);
  const eventId = messageId ? `wpsmsg:${messageId}` : eventIdFor({ ...payload, event_id: payload.event_id ?? body.event_id }, raw);
  const result = await ingestInboundEvent({
    appId: asString(appRow.app_id),
    botId: asString(botRow.bot_id),
    source: "event",
    type: asString(normalized.type, "message.user"),
    externalEventId: eventId,
    normalized,
    rawPayload: raw.toString("utf8"),
  });
  return reply.code(200).send({ ok: true, duplicate: result.duplicate });
}

async function handleCardWebhook(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const body = bodyObjectOf(request);
  const challenge = challengeOf(request, body);
  if (challenge !== undefined) return { challenge };
  if (!(await allowWebhookRate(request))) return reply.code(429).send({ ok: false, error: "rate limit exceeded" });
  const appRow = await resolveCardApp(request, body);
  if (!appRow || asString(appRow.status, "ACTIVE") !== "ACTIVE") {
    await audit({ actorType: "wps", actorId: "unknown", action: "webhook.card.rejected", resourceType: "webhook", resourceId: "callback", detail: { reason: "app_not_resolved_or_inactive" } });
    return reply.code(401).send({ ok: false, error: "app not found or inactive" });
  }
  if (!verifyCardRequest(request, body, appRow)) {
    await audit({ actorType: "wps", actorId: asString(appRow.app_id), action: "webhook.card.rejected", resourceType: "webhook", resourceId: "callback", detail: { reason: "kso1_invalid", app_id: asString(appRow.app_id) } });
    return reply.code(401).send({ ok: false, error: "invalid KSO-1 signature" });
  }
  const data = asObject(body.data);
  const callbackName = asString(body.callback_name) || asString(body.callback);
  const action = asObject(body.action);
  const approvalId = asString(data.approval_id) || asString(action.approval_id);
  const decisionRaw = asString(data.decision) || asString(action.decision);
  const decision = decisionRaw === "approve" || decisionRaw === "reject" ? decisionRaw : undefined;
  const actor = asObject(body.actor);
  const sender = asObject(body.sender);
  const userId = asString(actor.user_id)
    || asString(actor.id)
    || asString(sender.id)
    || asString(sender.user_id)
    || asString(body.user_id)
    || "unknown";
  const displayName = asString(actor.display_name)
    || asString(actor.name)
    || asString(sender.display_name)
    || asString(sender.name)
    || asString(sender.nickname)
    || asString(body.user_name)
    || userId;
  const raw = rawBodyOf(request);
  const externalId = asString(body.callback_id) || asString(body.event_id) || `sha256:${sha256Hex(raw)}`;
  if (approvalId && decision) {
    const botRow = await resolveBotForApp(appRow);
    const normalized = {
      app_id: asString(appRow.app_id),
      bot_id: asString(botRow?.bot_id) || asString(body.bot_id) || undefined,
      source: "card_callback",
      type: "card.action",
      actor: { user_id: userId, display_name: displayName },
      conversation: { chat_id: asString(body.chat_id) || `chat_${userId}`, chat_type: "single" },
      content: { approval_id: approvalId, decision, reason: asString(data.reason) || asString(action.reason), parameter_hash: asString(data.parameter_hash) || asString(action.parameter_hash) },
    };
    const result = await ingestInboundEvent({
      appId: asString(appRow.app_id),
      botId: botRow ? asString(botRow.bot_id) : undefined,
      source: "card_callback",
      type: "card.action",
      externalEventId: externalId,
      normalized,
      rawPayload: raw.toString("utf8"),
    });
    return reply.code(200).send({ code: 0, msg: "ok", duplicate: result.duplicate, callback_name: callbackName || "approval_decision" });
  }
  await audit({ actorType: "wps", actorId: userId, action: "webhook.card.received", resourceType: "webhook", resourceId: callbackName || externalId, detail: { app_id: asString(appRow.app_id), body: Object.keys(body) } });
  return reply.code(200).send({ code: 0, msg: "ok" });
}

async function handleBotWebhook(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
  const body = bodyObjectOf(request);
  const challenge = challengeOf(request, body);
  if (challenge !== undefined) return { challenge };
  if (!(await allowWebhookRate(request))) return reply.code(429).send({ ok: false, error: "rate limit exceeded" });
  const raw = rawBodyOf(request);
  const appRow = await resolveEventApp(request, body);
  if (!appRow || asString(appRow.status, "ACTIVE") !== "ACTIVE") {
    await audit({ actorType: "wps", actorId: "unknown", action: "webhook.bot.rejected", resourceType: "webhook", resourceId: "bot", detail: { reason: "app_not_resolved_or_inactive" } });
    return reply.code(401).send({ ok: false, error: "app not found or inactive" });
  }
  const signature = request.headers["x-wps-signature"];
  if (typeof signature !== "string" && !env.allowUnsignedWebhook) {
    return reply.code(401).send({ ok: false, error: "missing signature" });
  }
  if (typeof signature === "string") {
    const expected = createHash("sha256").update(raw).digest("hex");
    if (signature !== expected) return reply.code(401).send({ ok: false, error: "invalid signature" });
  }
  const botRow = await resolveBotForApp(appRow);
  if (!botRow) {
    await audit({ actorType: "wps", actorId: asString(appRow.app_id), action: "webhook.bot.ignored", resourceType: "webhook", resourceId: "bot", detail: { reason: "no_active_bot", app_id: asString(appRow.app_id) } });
    return reply.code(200).send({ ok: true, ignored: true, reason: "no_active_bot" });
  }
  const normalized = normalizeMessageBody(body, "bot_callback", appRow, botRow);
  const eventId = asString(body.message_id) || asString(body.event_id) || `sha256:${sha256Hex(raw)}`;
  const result = await ingestInboundEvent({
    appId: asString(appRow.app_id),
    botId: asString(botRow.bot_id),
    source: "bot_callback",
    type: asString(normalized.type, "message.user"),
    externalEventId: eventId,
    normalized,
    rawPayload: raw.toString("utf8"),
  });
  return reply.code(200).send({ ok: true, duplicate: result.duplicate });
}

function webhookProbe(endpoint: string) {
  return async (request: FastifyRequest) => {
    const challenge = challengeOf(request, bodyObjectOf(request));
    return challenge !== undefined ? { challenge } : { ok: true, endpoint };
  };
}

export function registerWebhookRoutes(app: FastifyInstance): void {
  app.get("/webhooks/wps/health", async () => ({ ok: true, endpoint: "wps-webhook" }));

  app.post("/webhooks/wps/challenge", async (request) => {
    const body = bodyObjectOf(request);
    const challenge = challengeOf(request, body) ?? "";
    return { challenge };
  });

  app.get("/webhooks/wps/event", webhookProbe("event"));
  app.get("/webhooks/wps/apps/:appId/event", webhookProbe("event"));
  app.get("/webhooks/wps/callback", webhookProbe("callback"));
  app.get("/webhooks/wps/apps/:appId/callback", webhookProbe("callback"));
  app.get("/webhooks/wps/bot", webhookProbe("bot"));
  app.get("/webhooks/wps/apps/:appId/bot", webhookProbe("bot"));

  app.post("/webhooks/wps/event", handleEventWebhook);
  app.post("/webhooks/wps/apps/:appId/event", handleEventWebhook);

  app.post("/webhooks/wps/callback", handleCardWebhook);
  app.post("/webhooks/wps/apps/:appId/callback", handleCardWebhook);

  app.post("/webhooks/wps/bot", handleBotWebhook);
  app.post("/webhooks/wps/apps/:appId/bot", handleBotWebhook);
}
