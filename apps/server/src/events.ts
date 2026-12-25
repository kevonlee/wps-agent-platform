import { newId, now, all, run } from "./db.js";
import { parseJson } from "./db.js";
import type { OutboxEventRow } from "./types.js";

export type OutboxHandler = (event: OutboxEventRow, payload: Record<string, unknown>) => Promise<void> | void;

const handlers = new Map<string, OutboxHandler>();
let processing = false;
let relayTimer: NodeJS.Timeout | null = null;

export function registerOutboxHandler(topic: string, handler: OutboxHandler): void {
  handlers.set(topic, handler);
}

export function enqueueOutbox(input: {
  topic: string;
  eventType: string;
  key: string;
  payload: unknown;
  eventId?: string;
}): string {
  const id = newId("out");
  const eventId = input.eventId ?? newId("evt");
  run(
    `INSERT INTO outbox_events (id, event_id, topic, key, event_type, payload, status, attempts, next_attempt_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?)`,
    id, eventId, input.topic, input.key, input.eventType, JSON.stringify(input.payload ?? {}), now(), now(),
  );
  queueMicrotask(() => void kickOutbox());
  return id;
}

export function isProcessed(consumerGroup: string, eventId: string): boolean {
  const existing = all("SELECT event_id FROM processed_events WHERE consumer_group = ? AND event_id = ?", consumerGroup, eventId);
  return existing.length > 0;
}

export function markProcessed(consumerGroup: string, eventId: string): boolean {
  try {
    run("INSERT INTO processed_events (consumer_group, event_id, processed_at) VALUES (?, ?, ?)", consumerGroup, eventId, now());
    return true;
  } catch {
    return false;
  }
}

async function processOutboxOnce(): Promise<number> {
  const rows = all<OutboxEventRow>(
    `SELECT * FROM outbox_events
     WHERE status IN ('PENDING', 'RETRY') AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
     ORDER BY created_at ASC LIMIT 20`,
    now(),
  );
  let processed = 0;
  for (const row of rows) {
    const handler = handlers.get(row.topic);
    run("UPDATE outbox_events SET status = 'SENDING', attempts = attempts + 1 WHERE id = ?", row.id);
    try {
      if (!handler) throw new Error(`no outbox handler for topic ${row.topic}`);
      const payload = parseJson<Record<string, unknown>>(row.payload, {});
      await handler(row, payload);
      run("UPDATE outbox_events SET status = 'SENT', sent_at = ?, last_error = NULL WHERE id = ?", now(), row.id);
    } catch (error) {
      const attempts = Number(row.attempts ?? 0) + 1;
      const message = error instanceof Error ? error.message : String(error);
      if (attempts >= 3) {
        run("UPDATE outbox_events SET status = 'DEAD', last_error = ? WHERE id = ?", message, row.id);
        run(
          "INSERT INTO dlq_messages (id, topic, message_key, payload, error, status, attempts, created_at) VALUES (?, ?, ?, ?, ?, 'NEW', ?, ?)",
          newId("dlq"), row.topic, row.key, row.payload, message, attempts, now(),
        );
      } else {
        const nextAttempt = new Date(Date.now() + attempts * 500).toISOString();
        run("UPDATE outbox_events SET status = 'RETRY', last_error = ?, next_attempt_at = ? WHERE id = ?", message, nextAttempt, row.id);
      }
    }
    processed += 1;
  }
  return processed;
}

export async function kickOutbox(): Promise<void> {
  if (processing) return;
  processing = true;
  try {
    for (let i = 0; i < 5; i += 1) {
      const count = await processOutboxOnce();
      if (count === 0) break;
    }
  } finally {
    processing = false;
  }
}

export function startOutboxRelay(): void {
  if (relayTimer) return;
  relayTimer = setInterval(() => void kickOutbox(), 350);
  relayTimer.unref?.();
}

export function stopOutboxRelay(): void {
  clearInterval(relayTimer ?? undefined);
  relayTimer = null;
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
