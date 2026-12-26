import { resolveCliAuthForWpsApp } from "./app-service.js";
import { get, newId, now, run } from "./db.js";
import { callCliApiJson } from "./mcp-cli.js";
import { cacheGetJson, cacheSetJson } from "./redis.js";

const NAME_CACHE_TTL_SECONDS = 24 * 60 * 60;
const MISS_CACHE_TTL_SECONDS = 60;
const LOOKUP_TIMEOUT_MS = 10000;
const NAME_FIELDS = ["name", "display_name", "real_name", "nickname", "user_name", "zh_name"];

type IdentityRow = { display_name?: string | null; name?: string | null };
type CachedIdentity = { displayName: string };
type NameCandidate = Record<string, unknown>;

const inflightLookups = new Map<string, Promise<void>>();

function asObject(value: unknown): NameCandidate {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as NameCandidate) : {};
}

function cleanDisplayName(value: unknown, userId: string): string {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed === userId) return "";
  return trimmed.slice(0, 120);
}

function extractDisplayName(payload: unknown): string {
  const root = asObject(payload);
  const data = asObject(root.data);
  const items = [
    ...(Array.isArray(data.items) ? data.items : []),
    ...(Array.isArray(root.items) ? root.items : []),
    ...(Array.isArray(data.users) ? data.users : []),
    ...(Array.isArray(root.users) ? root.users : []),
  ];
  const containers = [
    root,
    asObject(root.user),
    data,
    asObject(data.user),
    asObject(items[0]),
  ];
  for (const container of containers) {
    for (const field of NAME_FIELDS) {
      if (typeof container[field] === "string" && container[field].trim()) return container[field].trim();
    }
  }
  return "";
}

function cacheKey(appId: string, userId: string): string {
  return `wps:user:name:${appId}:${userId}`;
}

async function fetchWpsUserName(appId: string, userId: string): Promise<string> {
  const auth = await resolveCliAuthForWpsApp(appId);
  if (!auth) return "";
  const response = await callCliApiJson(auth, "GET", `/v7/users/${encodeURIComponent(userId)}`, LOOKUP_TIMEOUT_MS);
  return extractDisplayName(response.data);
}

async function readCache(key: string): Promise<CachedIdentity | undefined> {
  try {
    return await cacheGetJson<CachedIdentity>(key);
  } catch {
    return undefined;
  }
}

async function writeCache(key: string, displayName: string, ttlSeconds: number): Promise<void> {
  try {
    await cacheSetJson(key, { displayName }, ttlSeconds);
  } catch {
    // Cache is an optimization; identity resolution still works from Postgres/WPS API.
  }
}

async function persistIdentity(appId: string, userId: string, displayName: string, source: string): Promise<void> {
  const ts = now();
  await run(
    `INSERT INTO user_identities (id, app_id, wps_user_id, display_name, source, last_seen_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (app_id, wps_user_id) DO UPDATE
       SET display_name = EXCLUDED.display_name,
           source = EXCLUDED.source,
           last_seen_at = EXCLUDED.last_seen_at,
           updated_at = EXCLUDED.updated_at`,
    newId("uid"), appId, userId, displayName, source, ts, ts,
  );
}

async function updateExistingRows(appId: string, userId: string, displayName: string): Promise<void> {
  await run(
    "UPDATE conversations SET user_display_name = ? WHERE app_id = ? AND user_id = ? AND user_display_name <> ?",
    displayName, appId, userId, displayName,
  );
  await run(
    "UPDATE messages SET sender_display_name = ? WHERE app_id = ? AND direction = 'inbound' AND sender_user_id = ? AND sender_display_name <> ?",
    displayName, appId, userId, displayName,
  );
}

export async function applyWpsDisplayName(appId: string, userId: string, displayName: string): Promise<void> {
  if (!displayName) return;
  await updateExistingRows(appId, userId, displayName);
}

/** Resolve without remote I/O: payload hint, local identity cache, console mapping, Redis. */
export async function lookupCachedWpsDisplayName(input: {
  appId: string;
  userId: string;
  hint?: string;
}): Promise<string> {
  const userId = input.userId.trim();
  if (!userId || userId === "unknown") return "";
  const appId = input.appId.trim();
  const hint = cleanDisplayName(input.hint, userId);
  if (hint) {
    await persistIdentity(appId, userId, hint, "event_hint");
    await writeCache(cacheKey(appId, userId), hint, NAME_CACHE_TTL_SECONDS);
    return hint;
  }
  const identity = await get<IdentityRow>(
    "SELECT display_name FROM user_identities WHERE app_id = ? AND wps_user_id = ?",
    appId, userId,
  );
  const stored = cleanDisplayName(identity?.display_name, userId);
  if (stored) return stored;
  const consoleUser = await get<IdentityRow>(
    "SELECT name FROM users WHERE wps_user_id = ? AND status = 'ACTIVE'",
    userId,
  );
  const localName = cleanDisplayName(consoleUser?.name, userId);
  if (localName) {
    await persistIdentity(appId, userId, localName, "console_user");
    await writeCache(cacheKey(appId, userId), localName, NAME_CACHE_TTL_SECONDS);
    return localName;
  }
  const cached = await readCache(cacheKey(appId, userId));
  return cleanDisplayName(cached?.displayName, userId);
}

/** Resolve via WPS contact API (`GET /v7/users/{user_id}`), falling back to an empty string. */
export async function resolveWpsUserDisplayName(input: {
  appId: string;
  userId: string;
  hint?: string;
}): Promise<string> {
  const cached = await lookupCachedWpsDisplayName(input);
  if (cached) return cached;
  const userId = input.userId.trim();
  const appId = input.appId.trim();
  if (!userId || userId === "unknown" || !appId) return "";
  const key = cacheKey(appId, userId);
  const cachedMiss = await readCache(key);
  if (cachedMiss && cachedMiss.displayName === "") return "";
  try {
    const displayName = cleanDisplayName(await fetchWpsUserName(appId, userId), userId);
    if (!displayName) {
      await writeCache(key, "", MISS_CACHE_TTL_SECONDS);
      return "";
    }
    await persistIdentity(appId, userId, displayName, "wps_api");
    await writeCache(key, displayName, NAME_CACHE_TTL_SECONDS);
    return displayName;
  } catch (error) {
    await writeCache(key, "", MISS_CACHE_TTL_SECONDS);
    if (process.env.NODE_ENV !== "test") {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[wps-directory] 用户 ${userId} 姓名解析失败，回退为用户 ID：${reason.slice(0, 200)}`);
    }
    return "";
  }
}

/** Fire-and-forget lookup + backfill; deduplicated per app/user. */
export function scheduleWpsDisplayNameResolution(input: {
  appId: string;
  userId: string;
  hint?: string;
}): void {
  const userId = input.userId.trim();
  const appId = input.appId.trim();
  if (!userId || userId === "unknown" || !appId) return;
  const key = `${appId}:${userId}`;
  if (inflightLookups.has(key)) return;
  const task = (async () => {
    const displayName = await resolveWpsUserDisplayName(input);
    if (displayName) await applyWpsDisplayName(appId, userId, displayName);
  })()
    .catch(() => {
      // Resolution is best-effort; user ID remains the fallback.
    })
    .finally(() => {
      inflightLookups.delete(key);
    });
  inflightLookups.set(key, task);
}
