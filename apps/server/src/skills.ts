import { createHash } from "node:crypto";
import { unzipSync, type UnzipFileInfo } from "fflate";
import type { ToolDefinition, ToolRisk } from "@wps-agent/contracts";
import { parseJson } from "./db.js";

export const SKILL_RUN_TOOL_NAME = "skill_run";
export const SKILL_MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
export const SKILL_MAX_FILES = 200;
export const SKILL_MAX_FILE_BYTES = 4 * 1024 * 1024;
export const SKILL_MAX_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;
export const SKILL_MAX_INSTRUCTIONS_CHARS = 20_000;

export type SkillRuntime = "prompt" | "python";

export interface SkillScriptConfig {
  description?: string;
  timeout_ms?: number;
}

export interface SkillPackageFile {
  path: string;
  size: number;
  sha256: string;
}

export interface SkillManifest {
  format: "zip" | "markdown";
  runtime: SkillRuntime;
  name: string;
  version: string;
  description: string;
  instructions: string;
  instructions_chars: number;
  instructions_truncated: boolean;
  scripts: string[];
  script_config: Record<string, SkillScriptConfig>;
  requirements: string[];
  files: SkillPackageFile[];
  network: boolean;
  risk: ToolRisk;
  has_skill_md: boolean;
  frontmatter: Record<string, string>;
}

export interface ReleaseSkill {
  id: string;
  name: string;
  version: string;
  description: string;
  checksum: string;
  sourceRef: string;
  manifest: SkillManifest;
}

export interface ParseSkillOptions {
  name?: string;
  version?: string;
  description?: string;
}

export class SkillValidationError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SkillValidationError";
    this.code = code;
  }
}

function sha256Buffer(value: Buffer | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function cleanString(value: unknown, maxLength = 500): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLength);
}

function safeRelativePath(raw: string): string {
  const normalized = raw.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.length > 240 || normalized.includes("\0")) {
    throw new SkillValidationError("INVALID_SKILL_PATH", `Skill 包包含非法路径：${raw.slice(0, 120)}`);
  }
  if (normalized.startsWith("/")) {
    throw new SkillValidationError("INVALID_SKILL_PATH", `Skill 包不允许绝对路径：${raw.slice(0, 120)}`);
  }
  const parts = normalized.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) {
    throw new SkillValidationError("INVALID_SKILL_PATH", `Skill 包路径不允许包含相对路径跳转：${raw.slice(0, 120)}`);
  }
  return parts.join("/");
}

function isZipBuffer(buffer: Buffer): boolean {
  return buffer.length >= 4
    && buffer[0] === 0x50
    && buffer[1] === 0x4b
    && (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07);
}

function readZipEntries(buffer: Buffer): Map<string, Buffer> {
  let validationError = "";
  let count = 0;
  let total = 0;
  const rawEntries: Record<string, Uint8Array> = unzipSync(new Uint8Array(buffer), {
    filter: (info: UnzipFileInfo) => {
      const name = info.name;
      if (name.endsWith("/")) return false;
      if (name.startsWith("__MACOSX/") || name.endsWith(".DS_Store")) return false;
      const fileType = (info.attrs >>> 16) & 0xf000;
      if (fileType === 0xa000) {
        validationError = `Skill 包不允许符号链接：${name.slice(0, 120)}`;
        return false;
      }
      if (info.originalSize > SKILL_MAX_FILE_BYTES) {
        validationError = `Skill 包文件超过 ${SKILL_MAX_FILE_BYTES} 字节限制：${name.slice(0, 120)}`;
        return false;
      }
      count += 1;
      total += info.originalSize;
      if (count > SKILL_MAX_FILES) {
        validationError = `Skill 包文件数量超过 ${SKILL_MAX_FILES} 个限制`;
        return false;
      }
      if (total > SKILL_MAX_UNCOMPRESSED_BYTES) {
        validationError = `Skill 包解压后总大小超过 ${SKILL_MAX_UNCOMPRESSED_BYTES} 字节限制`;
        return false;
      }
      return true;
    },
  });
  if (validationError) throw new SkillValidationError("SKILL_PACKAGE_TOO_LARGE", validationError);
  const normalized = new Map<string, Buffer>();
  for (const [rawName, data] of Object.entries(rawEntries)) {
    const path = safeRelativePath(rawName);
    if (normalized.has(path)) throw new SkillValidationError("DUPLICATE_SKILL_PATH", `Skill 包包含重复文件：${path}`);
    normalized.set(path, Buffer.from(data));
  }
  if (!normalized.size) throw new SkillValidationError("EMPTY_SKILL_PACKAGE", "Skill 包为空");
  const skillMds = [...normalized.keys()]
    .filter((path) => path.split("/").pop()?.toLowerCase() === "skill.md")
    .sort((left, right) => left.split("/").length - right.split("/").length || left.length - right.length);
  if (!skillMds.length) {
    throw new SkillValidationError("SKILL_MD_REQUIRED", "Skill 包必须包含 SKILL.md（可放在 ZIP 根目录或单一顶层目录下）");
  }
  const rootSkillMd = skillMds[0];
  const rootDir = rootSkillMd.includes("/") ? rootSkillMd.slice(0, rootSkillMd.lastIndexOf("/")) : "";
  if (!rootDir) return normalized;
  const prefix = `${rootDir}/`;
  const stripped = new Map<string, Buffer>();
  for (const [path, data] of normalized) {
    if (!path.startsWith(prefix)) continue;
    const next = path.slice(prefix.length);
    if (!next) continue;
    if (stripped.has(next)) throw new SkillValidationError("DUPLICATE_SKILL_PATH", `Skill 包包含重复文件：${next}`);
    stripped.set(next, data);
  }
  if (!stripped.has("SKILL.md") && ![...stripped.keys()].some((path) => path.toLowerCase() === "skill.md")) {
    throw new SkillValidationError("SKILL_MD_REQUIRED", "Skill 包必须包含 SKILL.md");
  }
  return stripped;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if ((trimmed.startsWith("\"") && trimmed.endsWith("\"")) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1).replace(/\\n/g, "\n");
  }
  return trimmed;
}

function parseFrontmatter(content: string): { frontmatter: Record<string, string>; body: string } {
  if (!content.startsWith("---")) return { frontmatter: {}, body: content };
  const lines = content.split(/\r?\n/);
  if (lines[0].trim() !== "---") return { frontmatter: {}, body: content };
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === "---") {
      end = index;
      break;
    }
  }
  if (end < 0) return { frontmatter: {}, body: content };
  const frontmatter: Record<string, string> = {};
  let index = 1;
  while (index < end) {
    const line = lines[index];
    const match = /^([A-Za-z0-9_.-]+):\s*(.*)$/.exec(line);
    if (!match) {
      index += 1;
      continue;
    }
    const key = match[1].toLowerCase();
    const rawValue = match[2].trim();
    if (/^[|>][+-]?$/.test(rawValue)) {
      const collected: string[] = [];
      index += 1;
      while (index < end && (/^\s+/.test(lines[index]) || lines[index].trim() === "")) {
        collected.push(lines[index].replace(/^\s{2,4}/, ""));
        index += 1;
      }
      frontmatter[key] = rawValue.startsWith(">") ? collected.join(" ").trim() : collected.join("\n").trim();
      continue;
    }
    frontmatter[key] = unquote(rawValue);
    index += 1;
  }
  return { frontmatter, body: lines.slice(end + 1).join("\n").trim() };
}

function parseManifestJson(files: Map<string, Buffer>): Record<string, unknown> {
  const raw = files.get("manifest.json") ?? files.get("skill.json");
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not object");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new SkillValidationError("INVALID_SKILL_MANIFEST", "Skill 包中的 manifest.json 不是合法 JSON 对象");
  }
}

function parseRequirements(files: Map<string, Buffer>): string[] {
  const raw = files.get("requirements.txt");
  if (!raw) return [];
  return raw.toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .slice(0, 50);
}

function normalizeScripts(
  manifestJson: Record<string, unknown>,
  files: Map<string, Buffer>,
): { scripts: string[]; configs: Record<string, SkillScriptConfig> } {
  const discovered = [...files.keys()]
    .filter((path) => path.toLowerCase().endsWith(".py"))
    .filter((path) => !path.split("/").some((part) => part.startsWith(".") || part === "__pycache__"))
    .sort();
  const explicit = manifestJson.scripts;
  const entrypoints = Array.isArray(manifestJson.entrypoints)
    ? manifestJson.entrypoints.filter((item): item is string => typeof item === "string")
    : [];
  let scripts: string[];
  const configs: Record<string, SkillScriptConfig> = {};
  if (explicit && typeof explicit === "object" && !Array.isArray(explicit)) {
    scripts = Object.keys(explicit).map((script) => safeRelativePath(script));
    for (const [rawScript, rawConfig] of Object.entries(explicit)) {
      const script = safeRelativePath(rawScript);
      const config = rawConfig && typeof rawConfig === "object" && !Array.isArray(rawConfig)
        ? rawConfig as Record<string, unknown>
        : {};
      configs[script] = {
        ...(cleanString(config.description, 300) ? { description: cleanString(config.description, 300) } : {}),
        ...(typeof config.timeout_ms === "number" && Number.isFinite(config.timeout_ms)
          ? { timeout_ms: Math.max(1000, Math.min(60_000, Math.round(config.timeout_ms))) }
          : {}),
      };
    }
  } else if (Array.isArray(explicit)) {
    scripts = explicit.filter((item): item is string => typeof item === "string");
  } else {
    scripts = discovered;
  }
  for (const entry of entrypoints) {
    const safeEntry = safeRelativePath(entry);
    if (!scripts.includes(safeEntry)) scripts.push(safeEntry);
  }
  scripts = [...new Set(scripts.map((script) => safeRelativePath(script)))]
    .filter((script) => {
      if (!script.toLowerCase().endsWith(".py")) {
        throw new SkillValidationError("INVALID_SKILL_SCRIPT", `Skill 入口脚本必须是 .py 文件：${script}`);
      }
      if (!files.has(script)) {
        throw new SkillValidationError("SKILL_SCRIPT_MISSING", `Skill 入口脚本不存在：${script}`);
      }
      return !script.split("/").some((part) => part === "__pycache__");
    })
    .sort();
  for (const script of scripts) {
    if (!configs[script] && manifestJson.script_config && typeof manifestJson.script_config === "object" && !Array.isArray(manifestJson.script_config)) {
      const raw = (manifestJson.script_config as Record<string, unknown>)[script];
      if (raw && typeof raw === "object" && !Array.isArray(raw)) {
        const config = raw as Record<string, unknown>;
        configs[script] = {
          ...(cleanString(config.description, 300) ? { description: cleanString(config.description, 300) } : {}),
          ...(typeof config.timeout_ms === "number" && Number.isFinite(config.timeout_ms)
            ? { timeout_ms: Math.max(1000, Math.min(60_000, Math.round(config.timeout_ms))) }
            : {}),
        };
      }
    }
  }
  return { scripts, configs };
}

export function parseSkillPackage(buffer: Buffer, options: ParseSkillOptions = {}): { manifest: SkillManifest; checksum: string } {
  if (!buffer.length) throw new SkillValidationError("EMPTY_SKILL_PACKAGE", "Skill 包为空");
  if (buffer.length > SKILL_MAX_UPLOAD_BYTES) {
    throw new SkillValidationError("SKILL_PACKAGE_TOO_LARGE", `Skill 包超过 ${SKILL_MAX_UPLOAD_BYTES} 字节限制`);
  }
  const format: SkillManifest["format"] = isZipBuffer(buffer) ? "zip" : "markdown";
  let files: Map<string, Buffer>;
  if (format === "zip") {
    try {
      files = readZipEntries(buffer);
    } catch (error) {
      if (error instanceof SkillValidationError) throw error;
      throw new SkillValidationError("INVALID_SKILL_ZIP", `Skill ZIP 包解析失败：${error instanceof Error ? error.message : String(error)}`);
    }
  } else {
    files = new Map([["SKILL.md", buffer]]);
  }
  const skillMdPath = [...files.keys()].find((path) => path.toLowerCase() === "skill.md") ?? "SKILL.md";
  const skillMdRaw = files.get(skillMdPath);
  if (!skillMdRaw) throw new SkillValidationError("SKILL_MD_REQUIRED", "Skill 包必须包含 SKILL.md");
  if (skillMdRaw.length > 512 * 1024) throw new SkillValidationError("SKILL_MD_TOO_LARGE", "SKILL.md 超过 512KB 限制");
  const skillMd = skillMdRaw.toString("utf8");
  const { frontmatter, body } = parseFrontmatter(skillMd);
  const manifestJson = parseManifestJson(files);
  const { scripts, configs } = normalizeScripts(manifestJson, files);
  const explicitRuntime = cleanString(manifestJson.runtime, 20).toLowerCase();
  let runtime: SkillRuntime;
  if (explicitRuntime === "python" || explicitRuntime === "prompt") {
    runtime = explicitRuntime;
  } else {
    runtime = scripts.length ? "python" : "prompt";
  }
  if (runtime === "python" && !scripts.length) {
    throw new SkillValidationError("SKILL_SCRIPT_MISSING", "Skill 声明了 Python 运行时，但包内没有可用 .py 脚本");
  }
  const rawInstructions = (body || skillMd).trim();
  if (!rawInstructions) throw new SkillValidationError("SKILL_INSTRUCTIONS_EMPTY", "SKILL.md 没有可加载的指令内容");
  const instructionsChars = rawInstructions.length;
  const instructionsTruncated = instructionsChars > SKILL_MAX_INSTRUCTIONS_CHARS;
  const instructions = instructionsTruncated ? `${rawInstructions.slice(0, SKILL_MAX_INSTRUCTIONS_CHARS)}\n…（已截断）` : rawInstructions;
  const name = cleanString(options.name, 120)
    || cleanString(frontmatter.name, 120)
    || cleanString(manifestJson.name, 120);
  if (!name) throw new SkillValidationError("NAME_REQUIRED", "Skill 名称不能为空");
  const version = cleanString(options.version, 60)
    || cleanString(frontmatter.version, 60)
    || cleanString(manifestJson.version, 60)
    || "1.0.0";
  const description = cleanString(options.description, 500)
    || cleanString(frontmatter.description, 500)
    || cleanString(manifestJson.description, 500);
  const requirements = [...new Set([
    ...parseRequirements(files),
    ...(Array.isArray(manifestJson.requirements)
      ? manifestJson.requirements.filter((item): item is string => typeof item === "string").map((item) => cleanString(item, 200)).filter(Boolean)
      : []),
  ])].slice(0, 50);
  const fileEntries = [...files.entries()]
    .map(([path, data]) => ({ path, size: data.length, sha256: sha256Buffer(data) }))
    .sort((left, right) => left.path.localeCompare(right.path));
  const frontmatterRecord: Record<string, string> = {};
  for (const [key, value] of Object.entries(frontmatter)) frontmatterRecord[key] = value.slice(0, 500);
  const manifest: SkillManifest = {
    format,
    runtime,
    name,
    version,
    description,
    instructions,
    instructions_chars: instructionsChars,
    instructions_truncated: instructionsTruncated,
    scripts,
    script_config: configs,
    requirements,
    files: fileEntries,
    network: manifestJson.network === true,
    risk: "read",
    has_skill_md: true,
    frontmatter: frontmatterRecord,
  };
  return { manifest, checksum: sha256Buffer(buffer) };
}

export function extractSkillArchive(manifest: SkillManifest, archive: Buffer): Map<string, Buffer> {
  if (manifest.format === "markdown") {
    return new Map([["SKILL.md", archive]]);
  }
  const files = readZipEntries(archive);
  for (const expected of manifest.files) {
    const data = files.get(expected.path);
    if (!data) throw new SkillValidationError("SKILL_FILE_MISSING", `Skill 包缺少文件：${expected.path}`);
    if (data.length !== expected.size || sha256Buffer(data) !== expected.sha256) {
      throw new SkillValidationError("SKILL_CHECKSUM_MISMATCH", `Skill 包文件校验失败：${expected.path}`);
    }
  }
  return files;
}

export function skillManifestFromRow(row: Record<string, unknown>): SkillManifest {
  const raw = parseJson<Partial<SkillManifest> | null>(row.manifest, null);
  const manifest = raw && typeof raw === "object" ? raw : {};
  const scripts = Array.isArray(manifest.scripts) ? manifest.scripts.filter((item): item is string => typeof item === "string") : [];
  const files = Array.isArray(manifest.files)
    ? manifest.files.filter((item): item is SkillPackageFile => Boolean(item && typeof item === "object"))
    : [];
  const instructions = typeof manifest.instructions === "string"
    ? manifest.instructions
    : typeof row.description === "string" ? row.description : "";
  const runtime: SkillRuntime = manifest.runtime === "python" && scripts.length ? "python" : "prompt";
  return {
    format: manifest.format === "zip" ? "zip" : "markdown",
    runtime,
    name: typeof manifest.name === "string" ? manifest.name : String(row.name ?? ""),
    version: typeof manifest.version === "string" ? manifest.version : String(row.version ?? ""),
    description: typeof manifest.description === "string" ? manifest.description : String(row.description ?? ""),
    instructions,
    instructions_chars: typeof manifest.instructions_chars === "number" ? manifest.instructions_chars : instructions.length,
    instructions_truncated: Boolean(manifest.instructions_truncated),
    scripts,
    script_config: manifest.script_config && typeof manifest.script_config === "object" ? manifest.script_config : {},
    requirements: Array.isArray(manifest.requirements) ? manifest.requirements.filter((item): item is string => typeof item === "string") : [],
    files,
    network: manifest.network === true,
    risk: "read",
    has_skill_md: manifest.has_skill_md !== false,
    frontmatter: manifest.frontmatter && typeof manifest.frontmatter === "object" ? manifest.frontmatter : {},
  };
}

export function releaseSkillFromRow(row: Record<string, unknown>): ReleaseSkill {
  const manifest = skillManifestFromRow(row);
  return {
    id: String(row.id ?? ""),
    name: String(row.name ?? manifest.name),
    version: String(row.version ?? manifest.version),
    description: String(row.description ?? manifest.description),
    checksum: String(row.checksum ?? ""),
    sourceRef: String(row.source_ref ?? ""),
    manifest,
  };
}

export function skillHasPythonScripts(skill: Pick<ReleaseSkill, "manifest">): boolean {
  return skill.manifest.runtime === "python" && skill.manifest.scripts.length > 0;
}

export const SKILL_RUN_TOOL_DEFINITION: ToolDefinition = {
  name: SKILL_RUN_TOOL_NAME,
  label: "运行 Skill 脚本",
  description: "运行已绑定 Skill 中允许的 Python 入口脚本。脚本在隔离容器中执行，工作目录 /work 包含 Skill 文件临时副本且可写，/skill 为只读原目录；网络由 Runner 容器策略控制；返回退出码、stdout、stderr 和产物列表。",
  domain: "skill",
  risk: "read",
  identity: "app",
  parameters: {
    type: "object",
    properties: {
      skill: { type: "string", description: "已绑定 Skill 的名称或 ID" },
      script: { type: "string", description: "允许的入口脚本相对路径，例如 scripts/main.py；仅有一个脚本时可省略" },
      args: { type: "array", items: { type: "string" }, description: "传给脚本的命令行参数，不经过 shell" },
      stdin: { type: "string", description: "传给脚本标准输入的可选文本" },
      timeout_ms: { type: "number", description: "超时毫秒数，默认 15000，范围 1000-60000" },
    },
    required: ["skill"],
    additionalProperties: false,
  },
};

export function skillRunToolDefinition(skills: ReleaseSkill[]): ToolDefinition | undefined {
  const runnable = skills.filter(skillHasPythonScripts);
  if (!runnable.length) return undefined;
  const skillNames = [...new Set(runnable.map((skill) => skill.name))];
  const scriptLines = runnable.flatMap((skill) => skill.manifest.scripts.map((script) => {
    const desc = skill.manifest.script_config[script]?.description;
    return `${skill.name}: ${script}${desc ? `（${desc}）` : ""}`;
  }));
  const baseProperties = SKILL_RUN_TOOL_DEFINITION.parameters.properties as Record<string, unknown>;
  return {
    ...SKILL_RUN_TOOL_DEFINITION,
    description: `${SKILL_RUN_TOOL_DEFINITION.description} 可用脚本：${scriptLines.join("；").slice(0, 700)}`,
    parameters: {
      ...SKILL_RUN_TOOL_DEFINITION.parameters,
      properties: {
        ...baseProperties,
        skill: { type: "string", enum: skillNames, description: "已绑定 Skill 的名称" },
      },
    },
  };
}
