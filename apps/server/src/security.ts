import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { getSecretSync, fingerprintSecret as vaultFingerprint } from "./vault.js";

export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 32).toString("hex");
  return `${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [salt, expected] = stored.split(":");
  if (!salt || !expected) return false;
  const actual = scryptSync(password, salt, 32);
  const expectedBuffer = Buffer.from(expected, "hex");
  if (actual.length !== expectedBuffer.length) return false;
  return timingSafeEqual(actual, expectedBuffer);
}

export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function base64UrlNoPad(value: Buffer | string): string {
  const buffer = typeof value === "string" ? Buffer.from(value) : value;
  return buffer.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/**
 * WPS 事件订阅签名：HMAC-SHA256(app_id:topic:nonce:time:encrypted_data, app_secret)
 * 使用 URL 安全无填充 base64。WPS 实际推送的事件签名密钥为 App Secret（控制台 AppKey/AppSecret）。
 */
export function signWpsEvent(input: {
  appId: string;
  topic: string;
  nonce: string;
  time: string;
  encryptedData: string;
  appKey?: string;
}): string {
  const payload = `${input.appId}:${input.topic}:${input.nonce}:${input.time}:${input.encryptedData}`;
  return base64UrlNoPad(createHmac("sha256", input.appKey ?? getSecretSync("wps_app_secret")).update(payload).digest());
}

export function verifyWpsEventSignature(input: {
  appId: string;
  topic: string;
  nonce: string;
  time: string;
  encryptedData: string;
  signature: string;
  appKey?: string;
}): boolean {
  if (!input.signature) return false;
  return safeEqual(
    signWpsEvent({
      appId: input.appId,
      topic: input.topic,
      nonce: input.nonce,
      time: input.time,
      encryptedData: input.encryptedData,
      appKey: input.appKey,
    }),
    input.signature,
  );
}

/**
 * 事件订阅解密：encrypted_data 标准 base64 -> AES-CBC/PKCS7；
 * key = MD5(secretKey)，IV = nonce 的前 16 字节。
 */
function wpsCipherKey(secretKey?: string): Buffer {
  // WPS 文档：key 为 MD5(secretKey) 的十六进制字符串（32 字节，AES-256）。
  // 事件订阅的 secretKey 与事件签名一致，均为 App Secret。
  const hex = createHash("md5").update(secretKey ?? getSecretSync("wps_app_secret")).digest("hex");
  return Buffer.from(hex, "utf8");
}

function wpsEventIv(nonce: string): Buffer {
  const bytes = Buffer.from(nonce, "utf8");
  if (bytes.length >= 16) return bytes.subarray(0, 16);
  return Buffer.concat([bytes, Buffer.alloc(16 - bytes.length)]);
}

export function encryptWpsEvent(plainText: string, nonce: string, secretKey?: string): string {
  const key = wpsCipherKey(secretKey);
  const iv = wpsEventIv(nonce);
  const cipher = createCipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]).toString("base64");
}

export function decryptWpsEvent(encryptedData: string, nonce: string, secretKey?: string): string {
  const key = wpsCipherKey(secretKey);
  const iv = wpsEventIv(nonce);
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  return Buffer.concat([decipher.update(Buffer.from(encryptedData, "base64")), decipher.final()]).toString("utf8");
}

/**
 * KSO-1 签名：HMAC-SHA256(secretKey, "KSO-1"+Method+RequestURI+ContentType+KsoDate+sha256Hex(RequestBody))
 * Header：X-Kso-Date / X-Kso-Authorization: KSO-1 <accessKey>:<hexSignature>
 */
export function kso1Signature(input: {
  method: string;
  requestUri: string;
  contentType: string;
  ksoDate: string;
  rawBody: Buffer | string;
  secretKey: string;
}): string {
  const body = typeof input.rawBody === "string" ? Buffer.from(input.rawBody) : input.rawBody;
  const bodyHash = body.length > 0 ? sha256Hex(body) : "";
  const payload = `KSO-1${input.method.toUpperCase()}${input.requestUri}${input.contentType}${input.ksoDate}${bodyHash}`;
  return createHmac("sha256", input.secretKey).update(payload).digest("hex");
}

export function kso1Authorization(input: {
  accessKey: string;
  method: string;
  requestUri: string;
  contentType: string;
  ksoDate: string;
  rawBody: Buffer | string;
  secretKey: string;
}): string {
  const signature = kso1Signature(input);
  return `KSO-1 ${input.accessKey}:${signature}`;
}

export function verifyKso1(input: {
  method: string;
  requestUri: string;
  contentType: string;
  ksoDate: string;
  rawBody: Buffer | string;
  authorization: string;
  appId: string;
  secretKey: string;
}): boolean {
  if (!input.authorization || !input.ksoDate) return false;
  const parsed = /^KSO-1 ([^:]+):([0-9a-f]+)$/i.exec(input.authorization.trim());
  if (!parsed) return false;
  const [, accessKey, signature] = parsed;
  if (!safeEqual(accessKey, input.appId)) return false;
  const date = Date.parse(input.ksoDate);
  if (Number.isFinite(date) && Math.abs(Date.now() - date) > 5 * 60 * 1000) return false;
  const expected = kso1Signature({
    method: input.method,
    requestUri: input.requestUri,
    contentType: input.contentType,
    ksoDate: input.ksoDate,
    rawBody: input.rawBody,
    secretKey: input.secretKey,
  });
  return safeEqual(expected, signature.toLowerCase());
}

export function fingerprintSecret(value: string): string {
  return vaultFingerprint(value);
}
