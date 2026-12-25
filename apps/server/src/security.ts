import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "node:crypto";
import { env } from "./env.js";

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
 * WPS 事件订阅签名：HMAC-SHA256(app_id:topic:nonce:time:encrypted_data, app_key)
 * 使用 URL 安全无填充 base64。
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
  return base64UrlNoPad(createHmac("sha256", input.appKey ?? env.appKey).update(payload).digest());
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
export function encryptWpsEvent(plainText: string, nonce: string, secretKey = env.encryptKey): string {
  const key = createHash("md5").update(secretKey).digest();
  const iv = Buffer.from(nonce, "utf8").subarray(0, 16);
  const cipher = createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([cipher.update(plainText, "utf8"), cipher.final()]).toString("base64");
}

export function decryptWpsEvent(encryptedData: string, nonce: string, secretKey = env.encryptKey): string {
  const key = createHash("md5").update(secretKey).digest();
  const iv = Buffer.from(nonce, "utf8").subarray(0, 16);
  const decipher = createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([decipher.update(Buffer.from(encryptedData, "base64")), decipher.final()]).toString("utf8");
}

/**
 * KSO-1 签名：KSO-1 + Method + RequestURI + ContentType + KsoDate + sha256(RequestBody)
 * 具体取值需以企业真实 WPS 回调联调为准；本地测试使用一致的实现。
 */
export function signKso1(input: {
  method: string;
  requestUri: string;
  contentType: string;
  ksoDate: string;
  rawBody: Buffer | string;
  appKey?: string;
}): string {
  const bodyHash = sha256Hex(input.rawBody);
  const payload = `KSO-1${input.method.toUpperCase()}${input.requestUri}${input.contentType}${input.ksoDate}${bodyHash}`;
  return base64UrlNoPad(createHmac("sha256", input.appKey ?? env.appKey).update(payload).digest());
}

export function verifyKso1(input: {
  method: string;
  requestUri: string;
  contentType: string;
  ksoDate: string;
  rawBody: Buffer | string;
  signature: string;
  appKey?: string;
}): boolean {
  if (!input.signature) return false;
  return safeEqual(
    signKso1({
      method: input.method,
      requestUri: input.requestUri,
      contentType: input.contentType,
      ksoDate: input.ksoDate,
      rawBody: input.rawBody,
      appKey: input.appKey,
    }),
    input.signature,
  );
}

export function fingerprintSecret(value: string): string {
  const digest = sha256Hex(value);
  return `••••${digest.slice(-4)}`;
}
