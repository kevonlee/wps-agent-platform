import { Redis } from "ioredis";
import { env } from "./env.js";

export const redis = new Redis(env.redisUrl, {
  lazyConnect: true,
  maxRetriesPerRequest: 2,
  enableOfflineQueue: false,
});

redis.on("error", (error) => {
  if (env.nodeEnv !== "test") console.error("[redis] error", error.message);
});

export async function initRedis(): Promise<void> {
  if (redis.status === "ready") return;
  await redis.connect();
  await redis.ping();
}

export async function closeRedis(): Promise<void> {
  try {
    await redis.quit();
  } catch {
    redis.disconnect();
  }
}

export async function redisHealth(): Promise<{ ok: boolean; latency_ms: number; detail: string }> {
  const started = Date.now();
  try {
    const pong = await redis.ping();
    return { ok: pong === "PONG", latency_ms: Date.now() - started, detail: pong };
  } catch (error) {
    return { ok: false, latency_ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function acquireLock(key: string, token: string, ttlMs: number): Promise<boolean> {
  const result = await redis.set(key, token, "PX", ttlMs, "NX");
  return result === "OK";
}

export async function releaseLock(key: string, token: string): Promise<void> {
  const script = "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";
  await redis.eval(script, 1, key, token);
}

export async function checkRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<{ allowed: boolean; current: number; limit: number }> {
  const current = await redis.incr(key);
  if (current === 1) await redis.expire(key, windowSeconds);
  return { allowed: current <= limit, current, limit };
}

export async function acquireSemaphore(
  key: string,
  limit: number,
  token: string,
  leaseMs: number,
  waitMs: number,
): Promise<"acquired" | "timeout" | "unavailable"> {
  const script = `
    redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
    if redis.call('ZCARD', KEYS[1]) < tonumber(ARGV[2]) then
      redis.call('ZADD', KEYS[1], ARGV[3], ARGV[4])
      redis.call('PEXPIRE', KEYS[1], ARGV[5])
      return 1
    end
    return 0
  `;
  const deadline = Date.now() + Math.max(0, waitMs);
  try {
    while (true) {
      const current = Date.now();
      const result = await redis.eval(
        script,
        1,
        key,
        String(current),
        String(Math.max(1, limit)),
        String(current + Math.max(1000, leaseMs)),
        token,
        String(Math.max(1000, leaseMs) * 2),
      );
      if (Number(result) === 1) return "acquired";
      if (Date.now() >= deadline) return "timeout";
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  } catch {
    return "unavailable";
  }
}

export async function releaseSemaphore(key: string, token: string): Promise<void> {
  try {
    await redis.zrem(key, token);
  } catch {
    // Lease will expire automatically if Redis is unavailable.
  }
}

export async function cacheGetJson<T>(key: string): Promise<T | undefined> {
  const raw = await redis.get(key);
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

export async function cacheSetJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
  await redis.set(key, JSON.stringify(value), "EX", ttlSeconds);
}
