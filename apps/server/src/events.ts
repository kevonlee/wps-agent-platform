import { randomUUID } from "node:crypto";
import type { Consumer } from "kafkajs";
import { all, get, json, newId, now, parseJson, run, transaction } from "./db.js";
import { env } from "./env.js";
import { kafkaClient, publishKafka } from "./kafka.js";
import { acquireLock, releaseLock } from "./redis.js";
import type { OutboxEventRow } from "./types.js";

export type OutboxHandler = (event: OutboxEventRow, payload: Record<string, unknown>) => Promise<void> | void;

const handlers = new Map<string, OutboxHandler>();
let processing = false;
let relayTimer: NodeJS.Timeout | null = null;
let consumer: Consumer | null = null;
const relayLockKey = "wps-agent:outbox:relay";
const relayOwner = randomUUID();

function physicalTopic(topic: string): string {
  return `${env.kafkaTopicPrefix}${topic}`;
}

function logicalTopic(topic: string): string {
  const prefix = env.kafkaTopicPrefix;
  return prefix && topic.startsWith(prefix) ? topic.slice(prefix.length) : topic;
}

export const OUTBOX_TOPICS = [
  "wps.inbound.normalized",
  "agent.run.requested",
  "agent.run.control",
  "wps.outbound.commands",
  "platform.config.changed",
  "platform.audit",
];

export function registerOutboxHandler(topic: string, handler: OutboxHandler): void {
  handlers.set(topic, handler);
}

export async function enqueueOutbox(input: {
  topic: string;
  eventType: string;
  key: string;
  payload: unknown;
  eventId?: string;
}): Promise<string> {
  const id = newId("out");
  const eventId = input.eventId ?? newId("evt");
  await run(
    `INSERT INTO outbox_events (id, event_id, topic, key, event_type, payload, status, attempts, next_attempt_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)`,
    id, eventId, input.topic, input.key, input.eventType, json(input.payload ?? {}), now(), now(),
  );
  return id;
}

export async function isProcessed(consumerGroup: string, eventId: string): Promise<boolean> {
  const existing = await get("SELECT event_id FROM processed_events WHERE consumer_group = ? AND event_id = ?", consumerGroup, eventId);
  return Boolean(existing);
}

export async function markProcessed(consumerGroup: string, eventId: string): Promise<boolean> {
  const result = await run(
    `INSERT INTO processed_events (consumer_group, event_id, processed_at)
     VALUES (?, ?, ?) ON CONFLICT (consumer_group, event_id) DO NOTHING`,
    consumerGroup, eventId, now(),
  );
  return result.changes > 0;
}

function envelopeOf(row: OutboxEventRow, payload: Record<string, unknown>): Record<string, unknown> {
  return {
    event_id: row.event_id,
    topic: row.topic,
    key: row.key,
    event_type: row.event_type,
    payload,
    created_at: row.created_at,
  };
}

async function dispatchToHandlers(row: OutboxEventRow, payload: Record<string, unknown>): Promise<void> {
  const handler = handlers.get(row.topic);
  if (!handler) throw new Error(`no outbox handler for topic ${row.topic}`);
  await handler(row, payload);
}

async function processOutboxOnce(): Promise<number> {
  return transaction(async () => {
    const rows = await all<OutboxEventRow>(
      `SELECT * FROM outbox_events
       WHERE status IN ('PENDING', 'RETRY') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC LIMIT 20 FOR UPDATE SKIP LOCKED`,
      now(),
    );
    let processed = 0;
    for (const row of rows) {
      const payload = parseJson<Record<string, unknown>>(row.payload, {});
      await run("UPDATE outbox_events SET status = 'SENDING', attempts = attempts + 1 WHERE id = ?", row.id);
      try {
        if (env.kafkaDisabled) {
          await dispatchToHandlers(row, payload);
        } else {
          await publishKafka(physicalTopic(row.topic), row.key, envelopeOf(row, payload));
        }
        await run("UPDATE outbox_events SET status = 'SENT', sent_at = ?, last_error = NULL WHERE id = ?", now(), row.id);
      } catch (error) {
        const attempts = Number(row.attempts ?? 0) + 1;
        const message = error instanceof Error ? error.message : String(error);
        if (attempts >= 3) {
          await run("UPDATE outbox_events SET status = 'DEAD', last_error = ? WHERE id = ?", message, row.id);
          await run(
            `INSERT INTO dlq_messages (id, topic, message_key, payload, error, status, attempts, created_at)
             VALUES (?, ?, ?, ?, ?, 'NEW', ?, ?)`,
            newId("dlq"), row.topic, row.key, row.payload, message, attempts, now(),
          );
        } else {
          const nextAttempt = new Date(Date.now() + attempts * 500).toISOString();
          await run("UPDATE outbox_events SET status = 'RETRY', last_error = ?, next_attempt_at = ? WHERE id = ?", message, nextAttempt, row.id);
        }
      }
      processed += 1;
    }
    return processed;
  });
}

export async function kickOutbox(): Promise<void> {
  if (processing) return;
  processing = true;
  let acquired = false;
  try {
    acquired = await acquireLock(relayLockKey, relayOwner, 5000);
    if (!acquired) return;
    for (let i = 0; i < 5; i += 1) {
      const count = await processOutboxOnce();
      if (count === 0) break;
    }
  } finally {
    if (acquired) {
      try { await releaseLock(relayLockKey, relayOwner); } catch { /* ignore */ }
    }
    processing = false;
  }
}

async function handleKafkaEnvelope(topic: string, rawValue: Buffer | null): Promise<void> {
  if (!rawValue) return;
  const envelope = JSON.parse(rawValue.toString("utf8")) as {
    event_id?: string;
    key?: string;
    event_type?: string;
    payload?: Record<string, unknown>;
    created_at?: string;
  };
  const eventId = envelope.event_id ?? newId("evt");
  const consumerGroup = `${env.kafkaConsumerGroup}:${topic}`;
  if (await isProcessed(consumerGroup, eventId)) return;
  const row: OutboxEventRow = {
    id: "",
    event_id: eventId,
    topic,
    key: envelope.key ?? "",
    event_type: envelope.event_type ?? topic,
    payload: JSON.stringify(envelope.payload ?? {}),
    status: "SENT",
    attempts: 1,
    created_at: envelope.created_at ?? now(),
    sent_at: now(),
  };
  const payload = envelope.payload ?? {};
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await dispatchToHandlers(row, payload);
      await markProcessed(consumerGroup, eventId);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        const delay = Promise.withResolvers<void>();
        setTimeout(delay.resolve, attempt * 300);
        await delay.promise;
      }
    }
  }
  const message = lastError instanceof Error ? lastError.message : String(lastError);
  console.error(`[kafka] handler failed topic=${topic} event=${eventId}: ${message}`);
  await run(
    `INSERT INTO dlq_messages (id, topic, message_key, payload, error, status, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, 'NEW', 3, ?)`,
    newId("dlq"), topic, row.key, row.payload, message, now(),
  );
}

export async function startKafkaConsumer(): Promise<void> {
  if (env.kafkaDisabled) return;
  const topics = [...new Set([...OUTBOX_TOPICS, ...handlers.keys()])];
  consumer = kafkaClient().consumer({
    groupId: env.kafkaConsumerGroup,
    sessionTimeout: 30_000,
  });
  await consumer.connect();
  for (const topic of topics) {
    await consumer.subscribe({ topic: physicalTopic(topic), fromBeginning: false });
  }
  await consumer.run({
    eachMessage: async ({ topic, message }) => {
      await handleKafkaEnvelope(logicalTopic(topic), message.value);
    },
  });
}

export function startOutboxRelay(): void {
  if (relayTimer) return;
  relayTimer = setInterval(() => {
    void kickOutbox().catch((error) => {
      if (env.nodeEnv !== "test") console.error("[outbox] relay error", error instanceof Error ? error.message : error);
    });
  }, 350);
  relayTimer.unref?.();
}

export async function stopOutboxRelay(): Promise<void> {
  clearInterval(relayTimer ?? undefined);
  relayTimer = null;
  if (consumer) {
    const active = consumer;
    consumer = null;
    try {
      await active.disconnect();
    } catch {
      // ignore
    }
  }
}

export interface SseClient {
  id: string;
  write: (chunk: string) => void;
  close: () => void;
}

const subscriptions = new Map<string, Set<SseClient>>();

export function subscribeSse(topic: string, client: SseClient): () => void {
  let set = subscriptions.get(topic);
  if (!set) {
    set = new Set();
    subscriptions.set(topic, set);
  }
  set.add(client);
  return () => {
    set?.delete(client);
    if (set && set.size === 0) subscriptions.delete(topic);
  };
}

export function emitSse(topic: string, event: string, data: unknown): void {
  const set = subscriptions.get(topic);
  if (!set || set.size === 0) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const client of [...set]) {
    try {
      client.write(payload);
    } catch {
      set.delete(client);
    }
  }
}

export function emitRuntimeChanged(): void {
  emitSse("runtime", "runtime.updated", { ts: now() });
}
