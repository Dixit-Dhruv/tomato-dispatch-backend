import "dotenv/config";
import { fileURLToPath } from "node:url";
import path from "node:path";
import Fastify from "fastify";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import auth from "./auth.ts";
import { config } from "./config.ts";
import { registerErrorHandler } from "./errors.ts";
import { registerRoutes } from "./routes.ts";
import { pool } from "./db.ts";
import { redis } from "./redis.ts";
import { startDispatchWorkers } from "./dispatch.ts";
import { dispatchQueue, offerExpiryQueue } from "./queues.ts";

export async function buildServer() {
  const app = Fastify({
    logger: config.NODE_ENV !== "test",
    trustProxy: true
  });

  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (request, body, done) => {
    const buffer = body as Buffer;
    (request as unknown as { rawBody: Buffer }).rawBody = buffer;
    try {
      done(null, buffer.length ? JSON.parse(buffer.toString("utf8")) : {});
    } catch (error) {
      done(error as Error, undefined);
    }
  });

  await app.register(auth);
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: { title: "Tomato Dispatch API", version: "1.0.0" },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer", bearerFormat: "JWT" }
        }
      }
    }
  });
  await app.register(swaggerUi, { routePrefix: "/docs", uiConfig: { docExpansion: "list" } });
  registerErrorHandler(app);
  await registerRoutes(app);
  return app;
}

async function main() {
  const app = await buildServer();
  const workers = startDispatchWorkers();
  await app.listen({ port: config.PORT, host: config.HOST });
  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    app.log.info({ signal }, "Shutting down");
    await app.close();
    await workers.close();
    await Promise.all([dispatchQueue.close(), offerExpiryQueue.close()]);
    await redis.quit();
    await pool.end();
  };
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGINT", () => void shutdown("SIGINT"));
}

const isEntrypoint =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);

if (isEntrypoint) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}
