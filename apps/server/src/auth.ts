import { randomBytes } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ROLE_PERMISSIONS, type Role, type Permission } from "@wps-agent/contracts";
import { env } from "./env.js";
import { get, newId, now, run } from "./db.js";
import { verifyPassword } from "./security.js";
import { audit } from "./audit.js";
import { ApiError, apiError } from "./http.js";
import type { AuthContext } from "./types.js";

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  wps_user_id: string | null;
  password_hash: string;
  status: string;
}

interface SessionRow {
  id: string;
  user_id: string;
  csrf_token: string;
  expires_at: string;
}

function permissionsForRole(role: string): Permission[] {
  if (role in ROLE_PERMISSIONS) return ROLE_PERMISSIONS[role as Role];
  return [];
}

export async function createSession(userId: string): Promise<{ id: string; csrfToken: string; expiresAt: string }> {
  const id = newId("sess");
  const csrfToken = randomBytes(24).toString("hex");
  const expiresAt = new Date(Date.now() + env.sessionTtlMs).toISOString();
  await run("INSERT INTO sessions (id, user_id, csrf_token, expires_at, created_at) VALUES (?, ?, ?, ?, ?)", id, userId, csrfToken, expiresAt, now());
  return { id, csrfToken, expiresAt };
}

export function setSessionCookie(reply: FastifyReply, session: { id: string; expiresAt: string }): void {
  reply.setCookie("wp_session", session.id, {
    httpOnly: true,
    sameSite: "lax",
    secure: env.nodeEnv === "production",
    path: "/",
    expires: new Date(session.expiresAt),
  });
}

export function clearSessionCookie(reply: FastifyReply): void {
  reply.clearCookie("wp_session", { path: "/" });
}

export async function loadAuth(request: FastifyRequest): Promise<AuthContext | null> {
  const sessionId = request.cookies?.wp_session;
  if (!sessionId) return null;
  const session = await get<SessionRow>("SELECT id, user_id, csrf_token, expires_at FROM sessions WHERE id = ?", sessionId);
  if (!session) return null;
  if (session.expires_at <= now()) {
    await run("DELETE FROM sessions WHERE id = ?", session.id);
    return null;
  }
  const user = await get<UserRow>("SELECT id, email, name, role, wps_user_id, password_hash, status FROM users WHERE id = ?", session.user_id);
  if (!user || user.status !== "ACTIVE") return null;
  return {
    sessionId: session.id,
    csrfToken: session.csrf_token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role as Role,
      wps_user_id: user.wps_user_id,
    },
    permissions: permissionsForRole(user.role),
  };
}

export function userView(auth: AuthContext): Record<string, unknown> {
  return {
    id: auth.user.id,
    email: auth.user.email,
    name: auth.user.name,
    role: auth.user.role,
    wps_user_id: auth.user.wps_user_id,
    permissions: auth.permissions,
    csrf_token: auth.csrfToken,
  };
}

export async function login(email: string, password: string): Promise<{ auth: AuthContext; session: { id: string; csrfToken: string; expiresAt: string } }> {
  const user = await get<UserRow>("SELECT * FROM users WHERE email = ?", email.trim().toLowerCase());
  if (!user || user.status !== "ACTIVE" || !verifyPassword(password, user.password_hash)) {
    throw apiError(401, "INVALID_CREDENTIALS", "邮箱或密码不正确");
  }
  const session = await createSession(user.id);
  await run("UPDATE users SET last_login_at = ? WHERE id = ?", now(), user.id);
  const auth: AuthContext = {
    sessionId: session.id,
    csrfToken: session.csrfToken,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role as Role,
      wps_user_id: user.wps_user_id,
    },
    permissions: permissionsForRole(user.role),
  };
  await audit({
    actorType: "console",
    actorId: user.id,
    action: "auth.login",
    resourceType: "session",
    resourceId: session.id,
    detail: { email: user.email },
  });
  return { auth, session };
}

export function requireAuth(request: FastifyRequest): AuthContext {
  if (!request.auth) throw apiError(401, "UNAUTHENTICATED", "请先登录");
  return request.auth;
}

export function requirePermission(request: FastifyRequest, permission: Permission): AuthContext {
  const auth = requireAuth(request);
  if (!auth.permissions.includes(permission)) {
    throw apiError(403, "FORBIDDEN", `缺少权限：${permission}`, { required: permission });
  }
  return auth;
}

export function hasPermission(auth: AuthContext | undefined, permission: Permission): boolean {
  return Boolean(auth?.permissions.includes(permission));
}

export function registerAuthHooks(app: FastifyInstance): void {
  app.addHook("preHandler", async (request, reply) => {
    if (!request.url.startsWith("/api/v1")) return;
    if (request.url.startsWith("/api/v1/auth/login")) return;
    if (request.method === "OPTIONS") return;

    const auth = await loadAuth(request);
    if (!auth) {
      reply.code(401).send({ code: "UNAUTHENTICATED", message: "请先登录", trace_id: request._traceId });
      return;
    }
    request.auth = auth;

    if (!["GET", "HEAD", "OPTIONS"].includes(request.method)) {
      const csrf = request.headers["x-csrf-token"];
      if (typeof csrf !== "string" || csrf !== auth.csrfToken) {
        reply.code(403).send({ code: "CSRF_FAILED", message: "CSRF token 缺失或不匹配", trace_id: request._traceId });
        return;
      }
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      reply.code(error.statusCode).send({
        code: error.code,
        message: error.message,
        trace_id: request._traceId,
        ...(error.details === undefined ? {} : { details: error.details }),
      });
      return;
    }
    request.log.error(error);
    const status = error && typeof error === "object" && "statusCode" in error && typeof error.statusCode === "number" ? error.statusCode : 500;
    const message = error instanceof Error ? error.message : "服务内部错误";
    reply.code(status).send({
      code: status === 400 ? "BAD_REQUEST" : "INTERNAL_ERROR",
      message: status >= 500 ? "服务内部错误" : message,
      trace_id: request._traceId,
    });
  });
}
