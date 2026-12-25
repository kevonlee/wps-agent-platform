import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { env } from "./env.js";
import { initSchema } from "./db.js";
import { seedDatabase } from "./seed.js";
import { newId } from "./db.js";
import { registerAuthHooks } from "./auth.js";
import { initRuntime } from "./agent-runtime.js";
import { startOutboxRelay } from "./events.js";
import { registerAuthRoutes } from "./routes/auth.js";
import { registerConfigRoutes } from "./routes/config.js";
import { registerAgentRoutes } from "./routes/agents.js";
import { registerPluginRoutes } from "./routes/plugins.js";
import { registerRunRoutes } from "./routes/runs.js";
import { registerOpsRoutes } from "./routes/ops.js";
import { registerWebhookRoutes } from "./routes/webhooks.js";

async function main(): Promise<void> {
  initSchema();
  seedDatabase();

  const app = Fastify({
    logger: {
      level: env.nodeEnv === "test" ? "silent" : "info",
      transport: undefined,
    },
    bodyLimit: 12 * 1024 * 1024,
  });

  await app.register(cookie);
  await app.register(cors, { origin: true, credentials: true });
  await app.register(multipart, { limits: { fileSize: 10 * 1024 * 1024 } });

  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    request.rawBody = buffer;
    if (buffer.length === 0) {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(buffer.toString("utf8")));
    } catch (error) {
      done(error instanceof Error ? error : new Error("invalid json"));
    }
  });

  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = Buffer.isBuffer(body) ? body : Buffer.from(body);
    request.rawBody = buffer;
    done(null, buffer);
  });

  app.addHook("onRequest", async (request, reply) => {
    const incoming = request.headers["x-request-id"];
    request._traceId = typeof incoming === "string" && incoming.trim() ? incoming.trim() : newId("trace");
    reply.header("x-trace-id", request._traceId);
  });

  app.get("/healthz", async () => ({ ok: true, service: "wps-agent-platform", time: new Date().toISOString() }));

  registerAuthHooks(app);
  registerAuthRoutes(app);
  registerConfigRoutes(app);
  registerAgentRoutes(app);
  registerPluginRoutes(app);
  registerRunRoutes(app);
  registerOpsRoutes(app);
  registerWebhookRoutes(app);

  initRuntime();
  startOutboxRelay();

  if (existsSync(path.join(env.webDir, "index.html"))) {
    await app.register(fastifyStatic, {
      root: env.webDir,
      prefix: "/",
      wildcard: false,
    });
    app.setNotFoundHandler((request, reply) => {
      if (request.method === "GET" && !request.url.startsWith("/api/") && !request.url.startsWith("/webhooks/")) {
        const html = readFileSync(path.join(env.webDir, "index.html"), "utf8");
        reply.type("text/html; charset=utf-8").send(html);
        return;
      }
      reply.code(404).send({ code: "NOT_FOUND", message: "资源不存在", trace_id: request._traceId });
    });
  } else {
    app.setNotFoundHandler((request, reply) => {
      reply.code(404).send({ code: "NOT_FOUND", message: "资源不存在", trace_id: request._traceId });
    });
  }

  await app.listen({ port: env.port, host: env.host });
  const mode = env.nodeEnv;
  console.log(`[server] WPS Agent Platform ready on http://localhost:${env.port} (${mode})`);
  console.log(`[server] demo login: admin@wps.local / ${env.demoPassword}`);
  console.log(`[server] data: ${env.dbPath}`);
}

main().catch((error) => {
  console.error("[server] fatal", error);
  process.exitCode = 1;
});
