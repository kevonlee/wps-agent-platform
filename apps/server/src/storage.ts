import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { env } from "./env.js";

const s3 = new S3Client({
  endpoint: env.s3.endpoint,
  region: env.s3.region,
  credentials: {
    accessKeyId: env.s3.accessKeyId,
    secretAccessKey: env.s3.secretAccessKey,
  },
  forcePathStyle: env.s3.forcePathStyle,
});

export const bucket = env.s3.bucket;

export async function initStorage(): Promise<void> {
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  }
}

export async function putObject(key: string, body: Buffer | string, contentType = "application/octet-stream"): Promise<string> {
  await s3.send(new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: contentType,
  }));
  return `s3://${bucket}/${key}`;
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  const result = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  if (!result.Body) throw new Error(`object not found: ${key}`);
  const bytes = await result.Body.transformToByteArray();
  return Buffer.from(bytes);
}

export async function getObjectText(key: string): Promise<string> {
  return (await getObjectBuffer(key)).toString("utf8");
}

export async function deleteObject(key: string): Promise<void> {
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

export function keyFromRef(ref: string): string {
  const prefix = `s3://${bucket}/`;
  return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref;
}

export async function presignGet(ref: string, expiresSeconds = 900): Promise<string> {
  return getSignedUrl(
    s3,
    new GetObjectCommand({ Bucket: bucket, Key: keyFromRef(ref) }),
    { expiresIn: expiresSeconds },
  );
}

export async function storageHealth(): Promise<{ ok: boolean; latency_ms: number; detail: string }> {
  const started = Date.now();
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
    return { ok: true, latency_ms: Date.now() - started, detail: bucket };
  } catch (error) {
    return { ok: false, latency_ms: Date.now() - started, detail: error instanceof Error ? error.message : String(error) };
  }
}
