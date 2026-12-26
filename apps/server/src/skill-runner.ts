import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  type Dirent,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { env } from "./env.js";
import { getObjectBuffer, keyFromRef } from "./storage.js";
import type { ToolExecutionResult } from "./catalog.js";
import { extractSkillArchive, type ReleaseSkill, type SkillManifest } from "./skills.js";

const MAX_STDOUT_BYTES = 64 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 64 * 1024;
const MAX_ARGS = 50;
const MAX_ARG_CHARS = 4096;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 60_000;
const OUTPUT_DIRECTORY = "/work";
const CONTEXT_ENV_KEYS: Array<[keyof SkillExecutionContext, string]> = [
  ["runId", "SKILL_RUN_ID"],
  ["userId", "SKILL_USER_ID"],
  ["appId", "SKILL_APP_ID"],
  ["conversationId", "SKILL_CONVERSATION_ID"],
];

export interface SkillExecutionContext {
  runId?: string | null;
  userId?: string | null;
  appId?: string | null;
  conversationId?: string | null;
}

interface SkillRunArgs {
  skill: string;
  script: string;
  args: string[];
  stdin: string;
  timeoutMs: number;
}

interface ExecutionResult {
  code: number | null;
  signal: string | null;
  spawnError?: Error;
}

let activeRunnerCalls = 0;
const runnerWaiters: Array<() => void> = [];
let runnerCursor = 0;

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function fail(errorCode: string, summary: string, data: unknown = null): ToolExecutionResult {
  return { ok: false, data, summary, errorCode };
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function acquireRunnerSlot(): Promise<void> {
  if (activeRunnerCalls < env.skill.runnerMaxConcurrency) {
    activeRunnerCalls += 1;
    return;
  }
  await new Promise<void>((resolve) => runnerWaiters.push(resolve));
  activeRunnerCalls += 1;
}

function releaseRunnerSlot(): void {
  activeRunnerCalls = Math.max(0, activeRunnerCalls - 1);
  const next = runnerWaiters.shift();
  if (next) next();
}

function runnerBaseUrls(): string[] {
  return env.skill.runnerUrl
    .split(",")
    .map((value) => value.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function nextRunnerUrl(): string {
  const urls = runnerBaseUrls();
  const url = urls[runnerCursor % urls.length];
  runnerCursor = (runnerCursor + 1) % Math.max(1, urls.length);
  return url;
}

function cleanContextValue(value: string | null | undefined): string {
  return typeof value === "string" ? value.trim().replace(/[\r\n]/g, " ").slice(0, 300) : "";
}

function runnerContext(context: SkillExecutionContext): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key] of CONTEXT_ENV_KEYS) {
    const value = cleanContextValue(context[key]);
    if (value) result[key] = value;
  }
  return result;
}

function dockerContextEnv(context: SkillExecutionContext): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, envName] of CONTEXT_ENV_KEYS) {
    const value = cleanContextValue(context[key]);
    if (value) result[envName] = value;
  }
  return result;
}

function parseSkillRunArgs(raw: Record<string, unknown>, skills: ReleaseSkill[]): SkillRunArgs | ToolExecutionResult {
  const skillKey = typeof raw.skill === "string" ? raw.skill.trim() : "";
  if (!skillKey) return fail("INVALID_ARGUMENTS", "缺少 skill 参数");
  const skill = skills.find((item) => item.name === skillKey || item.id === skillKey);
  if (!skill) return fail("SKILL_NOT_FOUND", `未绑定 Skill：${skillKey}`);
  const manifest = skill.manifest;
  if (manifest.runtime !== "python" || !manifest.scripts.length) {
    return fail("SKILL_NOT_RUNNABLE", `Skill ${skill.name} 没有可执行的 Python 脚本`);
  }
  const scriptInput = typeof raw.script === "string" ? raw.script.trim().replace(/^\.\//, "") : "";
  const script = scriptInput || (manifest.scripts.length === 1 ? manifest.scripts[0] : "");
  if (!script) {
    return fail("SKILL_SCRIPT_REQUIRED", `Skill ${skill.name} 有多个脚本，请指定 script：${manifest.scripts.join(", ")}`);
  }
  if (!manifest.scripts.includes(script)) {
    return fail("SKILL_SCRIPT_NOT_ALLOWED", `Skill ${skill.name} 不允许执行脚本 ${script}；允许：${manifest.scripts.join(", ")}`);
  }
  if (!script.toLowerCase().endsWith(".py") || script.startsWith("/") || script.split("/").includes("..")) {
    return fail("SKILL_SCRIPT_NOT_ALLOWED", `脚本路径非法：${script}`);
  }
  const argValues = raw.args === undefined ? [] : raw.args;
  if (!Array.isArray(argValues) || argValues.length > MAX_ARGS || argValues.some((item) => typeof item !== "string")) {
    return fail("INVALID_ARGUMENTS", "args 必须是字符串数组，且最多 50 项");
  }
  const args = argValues as string[];
  if (args.some((arg) => arg.length > MAX_ARG_CHARS || arg.includes("\0"))) {
    return fail("INVALID_ARGUMENTS", "args 中单个参数过长或包含非法字符");
  }
  const stdinRaw = raw.stdin === undefined ? "" : raw.stdin;
  if (typeof stdinRaw !== "string") return fail("INVALID_ARGUMENTS", "stdin 必须是字符串");
  if (Buffer.byteLength(stdinRaw, "utf8") > MAX_STDIN_BYTES) {
    return fail("INVALID_ARGUMENTS", `stdin 超过 ${MAX_STDIN_BYTES} 字节限制`);
  }
  const configuredTimeout = manifest.script_config[script]?.timeout_ms ?? env.skill.runnerTimeoutMs;
  const requestedTimeout = typeof raw.timeout_ms === "number" && Number.isFinite(raw.timeout_ms)
    ? Math.round(raw.timeout_ms)
    : configuredTimeout;
  const maxTimeout = Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, env.skill.runnerMaxTimeoutMs));
  const timeoutMs = Math.max(MIN_TIMEOUT_MS, Math.min(maxTimeout, requestedTimeout));
  return { skill: skill.name, script, args, stdin: stdinRaw, timeoutMs };
}

function skillCacheRoot(): string {
  return env.skill.cacheDir || path.join(os.tmpdir(), "wps-agent-skill-cache");
}

function skillCacheKey(skill: ReleaseSkill): string {
  return `${skill.id}-${(skill.checksum || "nochecksum").slice(0, 24)}`;
}

function writeExtractedFiles(directory: string, manifest: SkillManifest, archive: Buffer): void {
  const files = extractSkillArchive(manifest, archive);
  const allowedPaths = new Set(manifest.files.map((file) => file.path));
  for (const [relative, data] of files) {
    if (!allowedPaths.has(relative)) continue;
    const compactPath = relative.replace(/\\/g, "/");
    if (compactPath.startsWith("/") || compactPath.split("/").some((part) => part === ".." || part === "." || !part)) {
      throw new Error(`非法 Skill 文件路径：${relative}`);
    }
    const target = path.join(directory, ...compactPath.split("/"));
    mkdirSync(path.dirname(target), { recursive: true, mode: 0o755 });
    writeFileSync(target, data, { mode: 0o644 });
    chmodSync(target, 0o644);
  }
}

async function materializeSkill(skill: ReleaseSkill): Promise<string> {
  const root = skillCacheRoot();
  const key = skillCacheKey(skill);
  const directory = path.join(root, key);
  const marker = path.join(directory, ".ready");
  if (existsSync(marker)) return directory;
  mkdirSync(root, { recursive: true, mode: 0o755 });
  if (!skill.sourceRef) throw new Error("Skill 没有可读取的包存储地址");
  const archive = await getObjectBuffer(keyFromRef(skill.sourceRef));
  if (skill.checksum && sha256(archive) !== skill.checksum) {
    throw new Error("Skill 包校验和不匹配");
  }
  const tempDirectory = `${directory}.tmp-${randomUUID()}`;
  rmSync(tempDirectory, { recursive: true, force: true });
  mkdirSync(tempDirectory, { recursive: true, mode: 0o755 });
  try {
    writeExtractedFiles(tempDirectory, skill.manifest, archive);
    writeFileSync(path.join(tempDirectory, ".ready"), "ready", { mode: 0o644 });
    try {
      renameSync(tempDirectory, directory);
    } catch {
      if (!existsSync(marker)) throw new Error("Skill 包缓存落盘失败");
      rmSync(tempDirectory, { recursive: true, force: true });
    }
  } catch (error) {
    rmSync(tempDirectory, { recursive: true, force: true });
    throw error;
  }
  return directory;
}

async function executeViaHttpRunner(
  parsed: SkillRunArgs,
  skill: ReleaseSkill,
  context: SkillExecutionContext,
): Promise<ToolExecutionResult> {
  const baseUrl = nextRunnerUrl();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), parsed.timeoutMs + 8000);
  timeout.unref?.();
  try {
    const response = await fetch(`${baseUrl}/execute`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(env.skill.runnerToken ? { "X-Skill-Runner-Token": env.skill.runnerToken } : {}),
      },
      body: JSON.stringify({
        cache_key: skillCacheKey(skill),
        script: parsed.script,
        args: parsed.args,
        stdin: parsed.stdin,
        timeout_ms: parsed.timeoutMs,
        skill_id: skill.id,
        skill_name: skill.name,
        skill_version: skill.version,
        context: runnerContext(context),
      }),
      signal: controller.signal,
    });
    const raw = await response.text();
    let body: Record<string, unknown> = {};
    try {
      body = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    } catch {
      body = {};
    }
    if (!response.ok) {
      return fail("SKILL_RUNNER_UNAVAILABLE", `Python Skill Runner HTTP ${response.status}: ${raw.slice(0, 300)}`, { runner: baseUrl });
    }
    if (typeof body.error_code === "string" && body.error_code) {
      return fail(body.error_code, String(body.error_message ?? body.error_code), body);
    }
    const timedOut = body.timed_out === true;
    const exitCode = typeof body.exit_code === "number" ? body.exit_code : null;
    const ok = body.ok === true && exitCode === 0 && !timedOut;
    const artifacts = Array.isArray(body.artifacts) ? body.artifacts : [];
    const data = {
      skill: { id: skill.id, name: skill.name, version: skill.version },
      script: parsed.script,
      exit_code: exitCode,
      signal: body.signal ?? null,
      stdout: typeof body.stdout === "string" ? body.stdout : "",
      stderr: typeof body.stderr === "string" ? body.stderr : "",
      duration_ms: typeof body.duration_ms === "number" ? body.duration_ms : 0,
      timed_out: timedOut,
      truncated: body.truncated === true,
      artifacts,
    };
    if (timedOut) {
      return {
        ok: false,
        errorCode: "SKILL_TIMEOUT",
        summary: `Skill ${skill.name} 执行超时（${parsed.timeoutMs} ms）`,
        data,
      };
    }
    return {
      ok,
      errorCode: ok ? undefined : "SKILL_EXECUTION_FAILED",
      summary: ok
        ? `Skill ${skill.name} / ${parsed.script} 执行成功`
        : `Skill ${skill.name} / ${parsed.script} 执行失败（exit ${exitCode ?? "unknown"}）`,
      data,
    };
  } catch (error) {
    const aborted = error instanceof Error && error.name === "AbortError";
    return fail(
      aborted ? "SKILL_TIMEOUT" : "SKILL_RUNNER_UNAVAILABLE",
      aborted ? `Python Skill Runner 调用超时（${parsed.timeoutMs} ms）` : `Python Skill Runner 不可用：${error instanceof Error ? error.message : String(error)}`,
      { runner: baseUrl },
    );
  } finally {
    clearTimeout(timeout);
  }
}

function chmodWorkTree(root: string): void {
  try {
    chmodSync(root, 0o777);
  } catch {
    return;
  }
  const walk = (directory: string, depth: number): void => {
    if (depth > 4) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(directory, String(entry.name));
      try {
        if (entry.isDirectory()) {
          chmodSync(full, 0o777);
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          chmodSync(full, 0o666);
        }
      } catch {
        // Best-effort permission adjustment for the sandbox user.
      }
    }
  };
  walk(root, 0);
}

function listArtifacts(root: string, excluded: Set<string>): Array<{ path: string; size: number }> {
  const result: Array<{ path: string; size: number }> = [];
  const walk = (directory: string, depth: number): void => {
    if (depth > 4 || result.length >= 100) return;
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (result.length >= 100) return;
      const full = path.join(directory, String(entry.name));
      const relative = path.relative(root, full).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      if (excluded.has(relative)) continue;
      try {
        const size = statSync(full).size;
        result.push({ path: relative, size });
      } catch {
        // Ignore disappearing temp files.
      }
    }
  };
  walk(root, 0);
  return result.sort((left, right) => left.path.localeCompare(right.path));
}

async function executeViaLocalDocker(
  parsed: SkillRunArgs,
  skill: ReleaseSkill,
  context: SkillExecutionContext,
  skillDirectory: string,
): Promise<ToolExecutionResult> {
  const scriptPath = path.join(skillDirectory, ...parsed.script.split("/"));
  if (!existsSync(scriptPath)) return fail("SKILL_SCRIPT_MISSING", `Skill 脚本不存在：${parsed.script}`);

  let workDirectory: string;
  try {
    workDirectory = mkdtempSync(path.join(os.tmpdir(), "wps-skill-work-"));
    cpSync(skillDirectory, workDirectory, { recursive: true });
    chmodWorkTree(workDirectory);
  } catch (error) {
    return fail("SKILL_RUNNER_UNAVAILABLE", `创建 Skill 工作目录失败：${error instanceof Error ? error.message : String(error)}`);
  }

  const containerName = `wps-skill-${randomUUID().slice(0, 12)}`;
  const dockerArgs = [
    "run",
    "-i",
    "--rm",
    "--pull=never",
    "--name", containerName,
    "--network", env.skill.runnerNetwork,
    "--memory", "256m",
    "--memory-swap", "256m",
    "--cpus", "0.5",
    "--pids-limit", "64",
    "--user", "65534:65534",
    "--read-only",
    "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,size=32m",
    "--security-opt", "no-new-privileges",
    "--cap-drop", "ALL",
    "-v", `${skillDirectory}:/skill:ro`,
    "-v", `${workDirectory}:${OUTPUT_DIRECTORY}:rw`,
    "-w", OUTPUT_DIRECTORY,
    "-e", "HOME=/tmp",
    "-e", "PYTHONDONTWRITEBYTECODE=1",
    "-e", "PYTHONUNBUFFERED=1",
    "-e", `SKILL_NAME=${skill.name}`,
    "-e", `SKILL_VERSION=${skill.version}`,
    ...Object.entries(dockerContextEnv(context)).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    env.skill.pythonImage,
    "python3",
    path.join(OUTPUT_DIRECTORY, ...parsed.script.split("/")),
    ...parsed.args,
  ];

  const startedAt = Date.now();
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let timedOut = false;

  const execution = await new Promise<ExecutionResult>((resolve) => {
    let settled = false;
    const finish = (value: ExecutionResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const child = spawn("docker", dockerArgs, { stdio: ["pipe", "pipe", "pipe"] });
    const killContainer = (): void => {
      spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore", timeout: 5000 });
      child.kill("SIGKILL");
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killContainer();
    }, parsed.timeoutMs + 1500);
    timer.unref?.();
    child.stdout.on("data", (chunk: Buffer) => {
      const remaining = Math.max(0, MAX_STDOUT_BYTES - stdoutBytes);
      if (!remaining) {
        stdoutTruncated = true;
        return;
      }
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stdoutChunks.push(part);
      stdoutBytes += part.length;
      if (chunk.length > remaining) stdoutTruncated = true;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const remaining = Math.max(0, MAX_STDERR_BYTES - stderrBytes);
      if (!remaining) {
        stderrTruncated = true;
        return;
      }
      const part = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      stderrChunks.push(part);
      stderrBytes += part.length;
      if (chunk.length > remaining) stderrTruncated = true;
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error) => finish({ code: null, signal: null, spawnError: error }));
    child.on("close", (code, signal) => finish({ code, signal }));
    if (parsed.stdin) child.stdin.write(parsed.stdin, "utf8");
    child.stdin.end();
  });

  if (timedOut) {
    spawnSync("docker", ["rm", "-f", containerName], { stdio: "ignore", timeout: 5000 });
  }
  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  const stderr = Buffer.concat(stderrChunks).toString("utf8");
  const excludedArtifacts = new Set([".ready", ...skill.manifest.files.map((file) => file.path)]);
  const artifacts = listArtifacts(workDirectory, excludedArtifacts);
  rmSync(workDirectory, { recursive: true, force: true });
  const durationMs = Date.now() - startedAt;
  const truncated = stdoutTruncated || stderrTruncated;

  if (execution.spawnError && (execution.spawnError as NodeJS.ErrnoException).code === "ENOENT") {
    return fail("SKILL_RUNNER_UNAVAILABLE", "未找到 docker 命令，无法启动 Python Skill Runner", {
      skill: skill.name,
      script: parsed.script,
    });
  }
  if (execution.spawnError) {
    return fail("SKILL_RUNNER_UNAVAILABLE", `Python Skill Runner 启动失败：${execution.spawnError.message}`, {
      skill: skill.name,
      script: parsed.script,
    });
  }
  if (timedOut) {
    return {
      ok: false,
      errorCode: "SKILL_TIMEOUT",
      summary: `Skill ${skill.name} 执行超时（${parsed.timeoutMs} ms）`,
      data: {
        skill: { id: skill.id, name: skill.name, version: skill.version },
        script: parsed.script,
        exit_code: execution.code,
        stdout,
        stderr,
        duration_ms: durationMs,
        timed_out: true,
        truncated,
        artifacts,
      },
    };
  }
  const ok = execution.code === 0;
  return {
    ok,
    errorCode: ok ? undefined : "SKILL_EXECUTION_FAILED",
    summary: ok
      ? `Skill ${skill.name} / ${parsed.script} 执行成功`
      : `Skill ${skill.name} / ${parsed.script} 执行失败（exit ${execution.code ?? "unknown"}）`,
    data: {
      skill: { id: skill.id, name: skill.name, version: skill.version },
      script: parsed.script,
      exit_code: execution.code,
      signal: execution.signal,
      stdout,
      stderr,
      duration_ms: durationMs,
      timed_out: false,
      truncated,
      artifacts,
    },
  };
}

export async function executeSkillRun(
  rawArgs: Record<string, unknown>,
  skills: ReleaseSkill[],
  context: SkillExecutionContext = {},
): Promise<ToolExecutionResult> {
  const parsed = parseSkillRunArgs(rawArgs, skills);
  if ("ok" in parsed) return parsed;
  const skill = skills.find((item) => item.name === parsed.skill || item.id === parsed.skill);
  if (!skill) return fail("SKILL_NOT_FOUND", `未绑定 Skill：${parsed.skill}`);

  const usePooledRunner = runnerBaseUrls().length > 0;
  try {
    await materializeSkill(skill);
  } catch (error) {
    return fail("SKILL_PACKAGE_INVALID", `Skill 包加载失败：${error instanceof Error ? error.message : String(error)}`);
  }

  await acquireRunnerSlot();
  try {
    if (usePooledRunner) return await executeViaHttpRunner(parsed, skill, context);
    const skillDirectory = path.join(skillCacheRoot(), skillCacheKey(skill));
    return await executeViaLocalDocker(parsed, skill, context, skillDirectory);
  } finally {
    releaseRunnerSlot();
  }
}
