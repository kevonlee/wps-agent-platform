import { newId, now, run } from "./db.js";
import type { FastifyRequest } from "fastify";

export interface AuditInput {
  actorType: "console" | "system" | "wps";
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  traceId?: string;
  detail?: unknown;
}

export function audit(input: AuditInput): void {
  run(
    `INSERT INTO audit_logs (id, actor_type, actor_id, action, resource_type, resource_id, trace_id, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newId("audit"),
    input.actorType,
    input.actorId,
    input.action,
    input.resourceType,
    input.resourceId,
    input.traceId ?? "",
    JSON.stringify(input.detail ?? {}),
    now(),
  );
}

export function actorFromRequest(request: FastifyRequest): { type: "console" | "system"; id: string; name?: string } {
  if (request.auth) {
    return { type: "console", id: request.auth.user.id, name: request.auth.user.name };
  }
  return { type: "system", id: "system" };
}

export function auditRequest(
  request: FastifyRequest,
  action: string,
  resourceType: string,
  resourceId: string,
  detail?: unknown,
): void {
  const actor = actorFromRequest(request);
  audit({
    actorType: actor.type,
    actorId: actor.id,
    action,
    resourceType,
    resourceId,
    traceId: request._traceId,
    detail,
  });
}
