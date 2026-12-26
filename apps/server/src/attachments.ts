import { createHash } from "node:crypto";
import { callCliApiJson, type CliApiResult, type WpsCliAuth } from "./mcp-cli.js";
import { resolveCliAuthForWpsApp } from "./app-service.js";
import { putObject } from "./storage.js";
import { extractDocumentText } from "./document-text.js";

export interface MessageAttachment {
  id: string;
  kind: "file" | "image" | "audio" | "video" | "other";
  source_type?: string;
  name?: string;
  size?: number;
  mime?: string;
  storage_key?: string;
  chat_id?: string;
  wps_message_id?: string;
  cloud_file_id?: string;
  link_id?: string;
  link_url?: string;
  drive_id?: string;
  file_id?: string;
  resolved?: boolean;
  storage_ref?: string;
  content_ref?: string;
  content_chars?: number;
  extracted_text?: string;
  truncated?: boolean;
  error?: string;
  note?: string;
}

const MAX_PROMPT_TEXT_CHARS = 12_000;
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

function attachmentId(prefix: string, value: string): string {
  return `${prefix}:${createHash("sha256").update(value).digest("hex").slice(0, 16)}`;
}

/** 解析 WPS 消息 content 中的附件/文件/图片/音视频元数据（不依赖正文）。 */
export function extractMessageAttachments(body: Record<string, unknown>): MessageAttachment[] {
   const message = obj(body.message);
   const content = obj(message.content ?? body.content);
   const result: MessageAttachment[] = [];
   const chat = obj(body.chat);
   const chatId = str(chat.id) || str(obj(body.conversation).chat_id) || str(body.chat_id);
   const wpsMessageId = str(message.id) || str(body.message_id);
   const location = { chat_id: chatId || undefined, wps_message_id: wpsMessageId || undefined };

  const pushCloudFile = (cloudInput: Record<string, unknown>, name?: string) => {
    const cloudId = str(cloudInput.id);
    const linkId = str(cloudInput.link_id);
    const linkUrl = str(cloudInput.link_url);
    if (!cloudId && !linkId && !linkUrl) return;
    const id = cloudId || linkId || attachmentId("file", linkUrl || JSON.stringify(cloudInput));
    if (result.some((item) => item.id === id || (linkId && item.link_id === linkId))) return;
    result.push({
      id,
      kind: "file",
      source_type: "cloud",
      name: name || str(cloudInput.name) || undefined,
      cloud_file_id: cloudId || undefined,
      link_id: linkId || undefined,
      link_url: linkUrl || undefined,
      ...location,
    });
  };

  const collectRichElements = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) collectRichElements(item);
      return;
    }
    const item = obj(value);
    if (Array.isArray(item.elements)) {
      for (const child of item.elements) collectRichElements(child);
    }
    const docContent = obj(item.doc_content);
    const docFile = obj(docContent.file);
    if (Object.keys(docFile).length) pushCloudFile(docFile, str(docContent.text) || str(docFile.name));
    const elementFile = obj(item.file);
    if (Object.keys(elementFile).length && (elementFile.link_id || elementFile.id)) {
      pushCloudFile(elementFile, str(docContent.text) || str(elementFile.name));
    }
  };
  const richText = obj(content.rich_text);
  if (Array.isArray(richText.elements)) collectRichElements(richText.elements);

  const file = obj(content.file);
  if (Object.keys(file).length) {
    const sourceType = str(file.type, "cloud");
    const cloud = obj(file.cloud);
    const local = obj(file.local);
    const p2p = obj(file.p2p);
    if (sourceType === "cloud" || cloud.id || cloud.link_id) {
      const cloudId = str(cloud.id);
      const linkId = str(cloud.link_id);
      const linkUrl = str(cloud.link_url);
      result.push({
        id: cloudId || linkId || attachmentId("file", linkUrl || JSON.stringify(cloud)),
        kind: "file",
        source_type: "cloud",
        cloud_file_id: cloudId || undefined,
        link_id: linkId || undefined,
        link_url: linkUrl || undefined,
        ...location,
      });
    } else if (sourceType === "local" || local.storage_key) {
      const storageKey = str(local.storage_key);
      result.push({
        id: storageKey || attachmentId("file", JSON.stringify(local)),
        kind: "file",
        source_type: "local",
        name: str(local.name) || undefined,
        size: num(local.size),
        storage_key: storageKey || undefined,
        ...location,
      });
    } else if (sourceType === "p2p" || p2p.ssid) {
      const ssid = str(p2p.ssid);
      result.push({
        id: ssid || attachmentId("file", JSON.stringify(p2p)),
        kind: "file",
        source_type: "p2p",
        name: str(p2p.name) || undefined,
        size: num(p2p.size),
        storage_key: ssid || undefined,
        ...location,
      });
    }
  }

  const image = obj(content.image);
  if (image.storage_key) {
    const storageKey = str(image.storage_key);
    result.push({
      id: storageKey,
      kind: "image",
      source_type: "local",
      name: str(image.name) || undefined,
      size: num(image.size),
      mime: str(image.type) || undefined,
      storage_key: storageKey,
      ...location,
    });
  }

  for (const kind of ["audio", "video"] as const) {
    const media = obj(content[kind]);
    const storageKey = str(media.storage_key);
    if (!storageKey) continue;
    const detail = obj(media.media);
    result.push({
      id: storageKey,
      kind,
      source_type: "local",
      name: str(media.name) || undefined,
      size: num(detail.size),
      storage_key: storageKey,
      ...location,
    });
  }

  return result;
}

function friendlyAttachmentError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  if (raw.includes("interface_company_doc") || raw.includes("ErrPrivileges")) {
    return "WPS 企业权益不足（interface_company_doc）：请联系企业管理员开通【商业高级版】或【商业旗舰版】并启用在线文档接口权益；这不是 OAuth scope 问题";
  }
  const scopeMatch = raw.match(/request scopes '([^']+)'/i);
  if (scopeMatch || raw.includes("invalid_scope") || raw.includes("PermissionDenied")) {
    const scope = scopeMatch?.[1];
    return scope
      ? `WPS 应用缺少权限 ${scope}，请在 WPS 开发者后台开通并加入应用 Scopes`
      : "WPS 应用缺少访问该文件所需的权限";
  }
  return raw.slice(0, 300);
}

async function cliData(auth: WpsCliAuth, path: string): Promise<Record<string, unknown>> {
  const response: CliApiResult = await callCliApiJson(auth, "GET", path);
  return obj(response.data);
}

async function fetchDownloadResponse(url: string): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 429)) return response;
      lastError = new Error(`下载文件失败 HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
  }
  if (lastError instanceof Error) throw lastError;
  throw new Error(lastError ? String(lastError) : "下载文件失败");
}

async function downloadToStorage(url: string, maxBytes: number): Promise<Buffer> {
  const response = await fetchDownloadResponse(url);
  if (!response.ok || !response.body) throw new Error(`下载文件失败 HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`文件超过自动保存上限（${Math.round(maxBytes / 1024 / 1024)} MB）`);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error(`文件超过自动保存上限（${Math.round(maxBytes / 1024 / 1024)} MB）`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
}

function safeFileName(name: string, fallback: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim();
  return cleaned.slice(0, 120) || fallback;
}

async function resolveCloudFile(auth: WpsCliAuth, appWpsId: string, attachment: MessageAttachment): Promise<MessageAttachment> {
  let driveId = attachment.drive_id ?? "";
  let fileId = attachment.file_id ?? (driveId ? attachment.cloud_file_id ?? "" : "");
  let lastError = "";
  if ((!driveId || !fileId) && attachment.link_id) {
    try {
      const link = await cliData(auth, `/v7/links/${encodeURIComponent(attachment.link_id)}/meta`);
      driveId = str(link.drive_id, driveId);
      fileId = str(link.file_id, fileId);
    } catch (error) {
      lastError = friendlyAttachmentError(error);
    }
  }
  if (!driveId || !fileId) {
    return { ...attachment, drive_id: driveId || undefined, file_id: fileId || undefined, error: lastError || "无法解析云文件所在网盘" };
  }

  let next: MessageAttachment = { ...attachment, drive_id: driveId, file_id: fileId };
  try {
    const meta = await cliData(auth, `/v7/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(fileId)}/meta`);
    next = {
      ...next,
      name: str(meta.name, next.name ?? "") || undefined,
      size: num(meta.size) ?? next.size,
      mime: str(meta.type) || next.mime,
    };
  } catch {
    // 文件元数据不是必需；即使获取失败仍可尝试内容抽取。
  }

  let extracted = "";
  let contentError = "";
  try {
    const content = await cliData(auth, `/v7/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(fileId)}/content?format=markdown`);
    extracted = str(content.markdown) || str(content.plain) || str(content.text);
    if (!extracted) contentError = "WPS 未返回可抽取的文本内容";
  } catch (error) {
    contentError = friendlyAttachmentError(error);
  }

  if (extracted) {
    const key = `attachments/extracted/${encodeURIComponent(appWpsId)}/${createHash("sha256").update(`${driveId}:${fileId}`).digest("hex").slice(0, 24)}.md`;
    const contentRef = await putObject(key, extracted, "text/markdown; charset=utf-8");
    next = {
      ...next,
      resolved: true,
      content_ref: contentRef,
      content_chars: extracted.length,
      extracted_text: extracted.slice(0, MAX_PROMPT_TEXT_CHARS),
      truncated: extracted.length > MAX_PROMPT_TEXT_CHARS,
    };
    return next;
  }

  // 内容抽取失败（例如二进制文件）时尝试下载并保存到对象存储，至少保证文件可追溯。
  try {
    const info = await cliData(auth, `/v7/drives/${encodeURIComponent(driveId)}/files/${encodeURIComponent(fileId)}/download`);
    const url = str(info.url);
    if (!url) throw new Error("WPS 未返回下载地址");
    const buffer = await downloadToStorage(url, MAX_DOWNLOAD_BYTES);
    const name = safeFileName(next.name ?? "", fileId);
    const key = `attachments/files/${encodeURIComponent(appWpsId)}/${createHash("sha256").update(`${driveId}:${fileId}`).digest("hex").slice(0, 24)}/${name}`;
    const storageRef = await putObject(key, buffer, next.mime || "application/octet-stream");
    return { ...next, resolved: true, storage_ref: storageRef, note: contentError ? `已保存原文件，但文本抽取失败：${contentError}` : undefined };
  } catch (error) {
    const downloadError = friendlyAttachmentError(error);
    return { ...next, error: contentError || downloadError };
  }
}

async function resolveLocalFile(auth: WpsCliAuth, appWpsId: string, attachment: MessageAttachment): Promise<MessageAttachment> {
  const chatId = attachment.chat_id ?? "";
  const messageId = attachment.wps_message_id ?? "";
  const storageKey = attachment.storage_key ?? "";
  if (!chatId || !messageId || !storageKey) {
    return { ...attachment, error: "本地附件缺少 WPS 会话或消息定位信息" };
  }
  const displayName = safeFileName(attachment.name ?? "", "attachment");
  let buffer: Buffer;
  let downloadUrl = "";
  try {
    const query = `?file_name=${encodeURIComponent(displayName.slice(0, 100))}`;
    const info = await cliData(
      auth,
      `/v7/chats/${encodeURIComponent(chatId)}/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(storageKey)}/download${query}`,
    );
    downloadUrl = str(info.url);
    if (!downloadUrl) throw new Error("WPS 未返回本地附件下载地址");
    buffer = await downloadToStorage(downloadUrl, MAX_DOWNLOAD_BYTES);
  } catch (error) {
    return { ...attachment, error: friendlyAttachmentError(error) };
  }

  const fileHash = createHash("sha256").update(`${chatId}:${messageId}:${storageKey}`).digest("hex").slice(0, 24);
  const fileKey = `attachments/files/${encodeURIComponent(appWpsId)}/${fileHash}/${displayName}`;
  const storageRef = await putObject(fileKey, buffer, attachment.mime || "application/octet-stream");

  let extracted = "";
  let note = "";
  try {
    const result = extractDocumentText(buffer, displayName, attachment.mime);
    extracted = result.text;
    note = result.note ?? "";
  } catch (error) {
    note = `文本抽取失败：${error instanceof Error ? error.message : String(error)}`;
  }

  if (extracted) {
    const contentKey = `attachments/extracted/${encodeURIComponent(appWpsId)}/${fileHash}.md`;
    const contentRef = await putObject(contentKey, extracted, "text/markdown; charset=utf-8");
    return {
      ...attachment,
      resolved: true,
      storage_ref: storageRef,
      content_ref: contentRef,
      content_chars: extracted.length,
      extracted_text: extracted.slice(0, MAX_PROMPT_TEXT_CHARS),
      truncated: extracted.length > MAX_PROMPT_TEXT_CHARS,
      note: note || undefined,
    };
  }
  return {
    ...attachment,
    resolved: true,
    storage_ref: storageRef,
    note: note || "已保存原文件，但未能抽取可读文本",
  };
}

export async function resolveMessageAttachments(appWpsId: string, attachments: MessageAttachment[]): Promise<MessageAttachment[]> {
  if (!attachments.length) return attachments;
  let auth: WpsCliAuth | undefined;
  let authError = "";
  try {
    auth = await resolveCliAuthForWpsApp(appWpsId);
    if (!auth) authError = "未找到对应的 WPS 应用";
  } catch (error) {
    authError = friendlyAttachmentError(error);
  }
  return Promise.all(attachments.map(async (attachment) => {
    if (attachment.source_type === "cloud" || attachment.cloud_file_id || attachment.link_id) {
      if (!auth) return { ...attachment, error: authError || "WPS 应用凭据不可用" };
      try {
        return await resolveCloudFile(auth, appWpsId, attachment);
      } catch (error) {
        return { ...attachment, error: friendlyAttachmentError(error) };
      }
    }
    if (attachment.kind === "file" && attachment.storage_key && ["local", "p2p", undefined].includes(attachment.source_type)) {
      if (!auth) return { ...attachment, error: authError || "WPS 应用凭据不可用" };
      try {
        return await resolveLocalFile(auth, appWpsId, attachment);
      } catch (error) {
        return { ...attachment, error: friendlyAttachmentError(error) };
      }
    }
    if (attachment.kind === "image") {
      return { ...attachment, note: "已记录图片元数据；当前模型路由为纯文本，未读取图片内容" };
    }
    return { ...attachment, note: "已记录附件元数据；该附件类型暂不支持自动下载" };
  }));
}

export function buildAttachmentPrompt(attachments: MessageAttachment[]): string {
  if (!attachments.length) return "";
  const lines: string[] = ["【用户发送的附件】"];
  attachments.forEach((attachment, index) => {
    const kindLabel: Record<MessageAttachment["kind"], string> = {
      file: "文件",
      image: "图片",
      audio: "音频",
      video: "视频",
      other: "附件",
    };
    const name = attachment.name || attachment.link_url || attachment.cloud_file_id || attachment.id;
    lines.push(`${index + 1}. ${kindLabel[attachment.kind]}：${name}`);
    if (attachment.size !== undefined) lines.push(`   - 大小：${attachment.size} 字节`);
    if (attachment.link_url) lines.push(`   - 链接：${attachment.link_url}`);
    if (attachment.cloud_file_id) lines.push(`   - WPS 云文件 ID：${attachment.cloud_file_id}`);
    if (attachment.content_chars !== undefined) lines.push(`   - 抽取字数：${attachment.content_chars}`);
    if (attachment.content_ref) lines.push(`   - 提取内容引用：${attachment.content_ref}`);
    if (attachment.storage_ref) lines.push(`   - 原文件引用：${attachment.storage_ref}`);
    if (attachment.error) lines.push(`   - 读取失败：${attachment.error}`);
    if (attachment.note) lines.push(`   - 说明：${attachment.note}`);
    if (attachment.extracted_text) {
      lines.push("   - 文件内容开始");
      lines.push(attachment.extracted_text);
      if (attachment.truncated) lines.push(`   - [内容已截断，仅展示前 ${MAX_PROMPT_TEXT_CHARS} 字]`);
      lines.push("   - 文件内容结束");
    }
  });
  return lines.join("\n");
}

export function buildMessageUserText(text: string, attachments: MessageAttachment[]): string {
  const attachmentText = buildAttachmentPrompt(attachments);
  if (text && attachmentText) return `${text}\n\n${attachmentText}`;
  return text || attachmentText;
}
