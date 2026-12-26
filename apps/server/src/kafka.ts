import { Kafka, logLevel, type Admin, type Producer } from "kafkajs";
import { env } from "./env.js";

let kafka: Kafka | null = null;
let producer: Producer | null = null;
let admin: Admin | null = null;

export function kafkaClient(): Kafka {
  if (!kafka) {
    kafka = new Kafka({
      clientId: env.kafkaClientId,
      brokers: env.kafkaBrokers,
      logLevel: logLevel.NOTHING,
      retry: { retries: 3, initialRetryTime: 200, maxRetryTime: 2000 },
    });
  }
  return kafka;
}

export async function initKafka(topics: string[]): Promise<void> {
  if (env.kafkaDisabled) return;
  producer = kafkaClient().producer({ allowAutoTopicCreation: true });
  await producer.connect();
  admin = kafkaClient().admin();
  await admin.connect();
  if (topics.length) {
    await admin.createTopics({
      waitForLeaders: true,
      topics: topics.map((topic) => ({ topic, numPartitions: 1, replicationFactor: 1 })),
    });
  }
}

export async function publishKafka(topic: string, key: string, value: unknown): Promise<void> {
  if (env.kafkaDisabled || !producer) {
    throw new Error("Kafka producer is not initialized");
  }
  await producer.send({
    topic,
    messages: [{ key, value: JSON.stringify(value) }],
  });
}

export async function kafkaHealth(): Promise<{ ok: boolean; latency_ms: number; detail: string }> {
  const started = Date.now();
  if (env.kafkaDisabled) return { ok: true, latency_ms: 0, detail: "disabled" };
  try {
    if (!admin) {
      admin = kafkaClient().admin();
      await admin.connect();
    }
    const cluster = await admin.describeCluster();
    return { ok: true, latency_ms: Date.now() - started, detail: `${cluster.brokers.length} broker(s)` };
  } catch (error) {
    return { ok: false, latency_ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function closeKafka(): Promise<void> {
  if (producer) {
    try { await producer.disconnect(); } catch { /* ignore */ }
    producer = null;
  }
  if (admin) {
    try { await admin.disconnect(); } catch { /* ignore */ }
    admin = null;
  }
}
