import path from "node:path";
import fs from "node:fs";

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

const rootDir = process.cwd();
const dataDir = path.resolve(rootDir, process.env.DATA_DIR ?? "data");

export const env = {
  nodeEnv: process.env.NODE_ENV ?? "development",
  host: process.env.HOST ?? "0.0.0.0",
  port: Number(process.env.PORT ?? 3001),
  dataDir,
  dbPath: path.join(dataDir, "platform.sqlite"),
  uploadDir: path.join(dataDir, "uploads"),
  webDir: path.resolve(rootDir, "../web/dist"),
  appId: process.env.WPS_APP_ID ?? "app_demo_wps",
  appSecret: process.env.WPS_APP_SECRET ?? "demo_app_secret",
  encryptKey: process.env.WPS_ENCRYPT_KEY ?? "demo_encrypt_key",
  appKey: process.env.WPS_APP_KEY ?? "demo_app_key",
  allowUnsignedWebhook: bool(process.env.WPS_ALLOW_UNSIGNED, true),
  mcpMode: process.env.WPS_MCP_MODE ?? "mock",
  cliPath: process.env.WPS365_CLI_PATH ?? path.resolve(rootDir, "../../wps365-cli"),
  sessionTtlMs: 8 * 60 * 60 * 1000,
  demoPassword: process.env.DEMO_PASSWORD ?? "Admin@123",
};

fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(env.uploadDir, { recursive: true });
