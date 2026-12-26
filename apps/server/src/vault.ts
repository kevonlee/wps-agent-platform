import { createHash } from "node:crypto";
import { env } from "./env.js";

type SecretMap = Record<string, string>;

let secrets: SecretMap = {};
let loaded = false;

function bootstrapSecrets(): SecretMap {
  return {
    wps_app_secret: env.appSecret,
    wps_encrypt_key: env.encryptKey,
    wps_app_key: env.appKey,
    wps_access_token: env.cliAccessToken,
    model_api_key: env.model.apiKey,
  };
}

function envFallback(name: string): string {
  const defaults = bootstrapSecrets();
  return defaults[name] ?? "";
}

function secretUrl(): string {
  return `${env.vault.addr.replace(/\/$/, "")}/v1/${env.vault.kvMount}/data/${env.vault.secretPath}`;
}

async function vaultFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${env.vault.addr.replace(/\/$/, "")}${path}`, {
    ...init,
    headers: {
      "x-vault-token": env.vault.token,
      "content-type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
}

async function writeSecrets(map: SecretMap): Promise<void> {
  const response = await vaultFetch(`/v1/${env.vault.kvMount}/data/${env.vault.secretPath}`, {
    method: "POST",
    body: JSON.stringify({ data: map }),
  });
  if (!response.ok) {
    throw new Error(`Vault write failed: HTTP ${response.status}`);
  }
}

export async function initSecrets(): Promise<void> {
  if (loaded) return;
  const response = await vaultFetch(`/v1/${env.vault.kvMount}/data/${env.vault.secretPath}`);
  if (response.status === 404) {
    if (!env.vault.bootstrapFromEnv) {
      throw new Error(`Vault secret path not found: ${env.vault.secretPath}`);
    }
    const defaults = bootstrapSecrets();
    await writeSecrets(defaults);
    secrets = { ...defaults };
    loaded = true;
    return;
  }
  if (!response.ok) {
    throw new Error(`Vault read failed: HTTP ${response.status}`);
  }
  const body = (await response.json()) as { data?: { data?: SecretMap } };
  const stored = body.data?.data ?? {};
  const merged: SecretMap = { ...stored };
  let missing = false;
  for (const [name, value] of Object.entries(bootstrapSecrets())) {
    if (merged[name] === undefined) {
      merged[name] = value;
      missing = true;
    }
  }
  if (missing && env.vault.bootstrapFromEnv) {
    await writeSecrets(merged);
  }
  secrets = merged;
  loaded = true;
}

export function getSecretSync(name: string): string {
  return secrets[name] ?? envFallback(name);
}

export function fingerprintSecret(value: string): string {
  const digest = createHash("sha256").update(value).digest("hex");
  return `••••${digest.slice(-4)}`;
}

export async function setSecret(name: string, value: string): Promise<void> {
  const next: SecretMap = { ...secrets, [name]: value };
  await writeSecrets(next);
  secrets = next;
}

export async function deleteSecret(name: string): Promise<void> {
  if (!(name in secrets)) return;
  const next: SecretMap = { ...secrets };
  delete next[name];
  await writeSecrets(next);
  secrets = next;
}

export async function refreshSecrets(): Promise<void> {
  loaded = false;
  await initSecrets();
}

export async function vaultHealth(): Promise<{ ok: boolean; latency_ms: number; detail: string }> {
  const started = Date.now();
  try {
    const response = await fetch(`${env.vault.addr.replace(/\/$/, "")}/v1/sys/health`, { signal: AbortSignal.timeout(3000) });
    return {
      ok: response.ok || response.status === 429 || response.status === 472 || response.status === 473,
      latency_ms: Date.now() - started,
      detail: `HTTP ${response.status}`,
    };
  } catch (error) {
    return { ok: false, latency_ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
  }
}
