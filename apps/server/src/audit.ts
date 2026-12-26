import type { FastifyRequest } from "fastify";
import { newId, now, run } from "./db.js";

export interface AuditInput {
  actorType: "console" | "system" | "wps";
  actorId: string;
  action: string;
  resourceType: string;
  resourceId: string;
  traceId?: string;
  detail?: unknown;
}

export async function audit(input: AuditInput): Promise<void> {
  await run(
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

export async function auditRequest(
  request: FastifyRequest,
  action: string,
  resourceType: string,
  resourceId: string,
  detail?: unknown,
): Promise<void> {
  const actor = actorFromRequest(request);
  await audit({
    actorType: actor.type,
    actorId: actor.id,
    action,
    resourceType,
    resourceId,
    traceId: request._traceId,
    detail,
  });
}
