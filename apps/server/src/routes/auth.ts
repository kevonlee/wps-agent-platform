import type { FastifyInstance } from "fastify";
import { clearSessionCookie, login, requireAuth, setSessionCookie, userView } from "../auth.js";
import { audit, actorFromRequest } from "../audit.js";
import { bodyString, requireBody } from "../http.js";
import { run } from "../db.js";

export function registerAuthRoutes(app: FastifyInstance): void {
  app.post("/api/v1/auth/login", async (request, reply) => {
    const body = requireBody(request);
    const email = bodyString(body, "email");
    const password = bodyString(body, "password");
    const result = await login(email, password);
    setSessionCookie(reply, result.session);
    return userView(result.auth);
  });

  app.get("/api/v1/auth/me", async (request) => {
    const auth = requireAuth(request);
    return userView(auth);
  });

  app.post("/api/v1/auth/logout", async (request, reply) => {
    const auth = requireAuth(request);
    const actor = actorFromRequest(request);
    await run("DELETE FROM sessions WHERE id = ?", auth.sessionId);
    clearSessionCookie(reply);
    await audit({
      actorType: "console",
      actorId: actor.id,
      action: "auth.logout",
      resourceType: "session",
      resourceId: auth.sessionId,
      traceId: request._traceId,
    });
    return { ok: true };
  });
}
