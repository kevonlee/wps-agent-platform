import type { FastifyReply, FastifyRequest } from "fastify";
import type { AuthContext } from "./types.js";

export class ApiError extends Error {
  statusCode: number;
  code: string;
  details?: unknown;
  traceId?: string;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function apiError(statusCode: number, code: string, message: string, details?: unknown): ApiError {
  return new ApiError(statusCode, code, message, details);
}

export function errorBody(error: ApiError, traceId?: string): Record<string, unknown> {
  const body: Record<string, unknown> = {
    code: error.code,
    message: error.message,
    trace_id: error.traceId ?? traceId ?? "",
  };
  if (error.details !== undefined) body.details = error.details;
  return body;
}

export function replyError(reply: FastifyReply, statusCode: number, code: string, message: string, details?: unknown): FastifyReply {
  const authTrace = reply.request?._traceId;
  return reply.code(statusCode).send({
    code,
    message,
    trace_id: authTrace ?? reply.request?.id ?? "",
    ...(details === undefined ? {} : { details }),
  });
}

export function requireBody<T extends Record<string, unknown>>(request: FastifyRequest): T {
  if (!request.body || typeof request.body !== "object" || Array.isArray(request.body)) {
    throw apiError(400, "INVALID_BODY", "request body must be a JSON object");
  }
  return request.body as T;
}

export function bodyString(body: Record<string, unknown>, key: string, fallback = ""): string {
  const value = body[key];
  return typeof value === "string" ? value : fallback;
}

export function bodyNumber(body: Record<string, unknown>, key: string, fallback: number): number {
  const value = body[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function bodyBool(body: Record<string, unknown>, key: string, fallback = false): boolean {
  const value = body[key];
  return typeof value === "boolean" ? value : fallback;
}

export function bodyObject(body: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = body[key];
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function bodyArray<T = unknown>(body: Record<string, unknown>, key: string): T[] {
  const value = body[key];
  return Array.isArray(value) ? (value as T[]) : [];
}

declare module "fastify" {
  interface FastifyRequest {
    _traceId: string;
    auth?: AuthContext;
    rawBody?: Buffer;
  }
}
