import path from "node:path";

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const rootDir = process.cwd();

function resolvePublicBaseUrl(): string {
  const explicit = (process.env.PUBLIC_BASE_URL ?? process.env.WEBHOOK_PUBLIC_BASE_URL ?? "").trim();
  if (explicit) return explicit.replace(/\/+$/, "");
  const callback = (process.env.WPS_CALLBACK_URL ?? "").trim();
  if (callback) {
    try {
      return new URL(callback).origin;
    } catch {
      // Ignore malformed legacy callback URL; callers fall back to the browser origin.
    }
  }
  return "";
}

const publicBaseUrl = resolvePublicBaseUrl();

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  host: process.env.HOST ?? "0.0.0.0",
  port: int(process.env.PORT, 3001),
  publicBaseUrl,
  webDir: path.resolve(rootDir, "../web/dist"),

  databaseUrl:
    process.env.DATABASE_URL ??
    "postgres://wps:wps_dev_password@127.0.0.1:5432/wps_agent",
  dbResetOnStart: bool(process.env.DB_RESET_ON_START, false),

  kafkaBrokers: (process.env.KAFKA_BROKERS ?? "127.0.0.1:9092")
    .split(",")
    .map((broker) => broker.trim())
    .filter(Boolean),
  kafkaClientId: process.env.KAFKA_CLIENT_ID ?? "wps-agent-platform",
  kafkaConsumerGroup: process.env.KAFKA_CONSUMER_GROUP ?? "wps-agent-platform",
  kafkaTopicPrefix: process.env.KAFKA_TOPIC_PREFIX ?? "",
  kafkaDisabled: bool(process.env.KAFKA_DISABLED, false),

  redisUrl: process.env.REDIS_URL ?? "redis://127.0.0.1:6379",

  s3: {
    endpoint: process.env.S3_ENDPOINT ?? "http://127.0.0.1:9000",
    region: process.env.S3_REGION ?? "us-east-1",
    accessKeyId: process.env.S3_ACCESS_KEY ?? "minioadmin",
    secretAccessKey: process.env.S3_SECRET_KEY ?? "minioadmin123",
    bucket: process.env.S3_BUCKET ?? "wps-agent-platform",
    forcePathStyle: bool(process.env.S3_FORCE_PATH_STYLE, true),
  },

  vault: {
    addr: process.env.VAULT_ADDR ?? "http://127.0.0.1:8200",
    token: process.env.VAULT_TOKEN ?? "root",
    kvMount: process.env.VAULT_KV_MOUNT ?? "secret",
    secretPath: process.env.VAULT_SECRET_PATH ?? "wps-agent-platform",
    bootstrapFromEnv: bool(process.env.VAULT_BOOTSTRAP_FROM_ENV, true),
  },

  model: {
    provider: process.env.MODEL_PROVIDER ?? "openai-compatible",
    baseUrl: process.env.MODEL_BASE_URL ?? "",
    apiKey: process.env.MODEL_API_KEY ?? "",
    name: process.env.MODEL_NAME ?? "",
    contextWindow: int(process.env.MODEL_CONTEXT_WINDOW, 128000),
    maxTokens: int(process.env.MODEL_MAX_TOKENS, 4096),
  },

  appId: process.env.WPS_APP_ID ?? "app_wps_agent",
  botId: process.env.WPS_BOT_ID ?? "bot_wps_assistant",
  appSecret: process.env.WPS_APP_SECRET ?? "change_me",
  encryptKey: process.env.WPS_ENCRYPT_KEY ?? "change_me",
  appKey: process.env.WPS_APP_KEY ?? "change_me",
  allowUnsignedWebhook: bool(process.env.WPS_ALLOW_UNSIGNED, false),

  mcpMode: process.env.WPS_MCP_MODE ?? "cli",
  cliPath: process.env.WPS365_CLI_PATH ?? path.resolve(rootDir, "../../wps365-cli"),
  cliAuth: process.env.WPS365_AUTH ?? "",
  cliAccessToken: process.env.WPS365_ACCESS_TOKEN ?? "",
  cliConfigDir: process.env.WPS365_CONFIG_DIR ?? "",

  skill: {
    pythonImage: process.env.SKILL_PYTHON_IMAGE ?? "python:3.12-slim",
    runnerTimeoutMs: int(process.env.SKILL_RUNNER_TIMEOUT_MS, 15_000),
    runnerMaxTimeoutMs: int(process.env.SKILL_RUNNER_MAX_TIMEOUT_MS, 60_000),
    runnerUrl: process.env.SKILL_RUNNER_URL ?? "",
    runnerToken: process.env.SKILL_RUNNER_TOKEN ?? "",
    runnerNetwork: process.env.SKILL_RUNNER_NETWORK ?? "bridge",
    runnerMaxConcurrency: Math.max(1, int(process.env.SKILL_RUNNER_MAX_CONCURRENCY, 32)),
    cacheDir: process.env.SKILL_CACHE_DIR ?? path.resolve(rootDir, "data/skill-cache"),
  },

  run: {
    leaseMs: Math.max(15_000, int(process.env.RUN_LEASE_MS, 45_000)),
    waitingInputTtlMs: Math.max(10_000, int(process.env.RUN_WAITING_INPUT_TTL_MS, 10 * 60 * 1000)),
    approvalTtlMs: Math.max(10_000, int(process.env.RUN_APPROVAL_TTL_MS, 30 * 60 * 1000)),
    queueTimeoutMs: Math.max(10_000, int(process.env.RUN_QUEUE_TIMEOUT_MS, 2 * 60 * 1000)),
    reaperIntervalMs: Math.max(5_000, int(process.env.RUN_REAPER_INTERVAL_MS, 30_000)),
  },

  sessionTtlMs: 8 * 60 * 60 * 1000,
  demoPassword: process.env.DEMO_PASSWORD ?? "Admin@123",
  seedDemoData: bool(process.env.SEED_DEMO_DATA, false),
};
