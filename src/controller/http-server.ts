import helmet from "@fastify/helmet";
import Fastify, { type FastifyBaseLogger } from "fastify";
import type { ScanRepository } from "../persistence/scan-repository.js";
import type { ScanService } from "../service/scan-service.js";
import { registerScanController } from "./scan-controller.js";

interface HttpServerOptions {
  service: ScanService;
  repository: ScanRepository;
  logger: FastifyBaseLogger;
  apiToken?: string;
  acceptingWork: () => boolean;
}

export async function buildHttpServer(options: HttpServerOptions) {
  const app = Fastify({ loggerInstance: options.logger });
  await app.register(helmet);

  app.addHook("onRequest", async (request, reply) => {
    const publicHealth = request.method === "GET" && request.url.split("?")[0] === "/health";
    if (options.apiToken && !publicHealth && request.headers.authorization !== `Bearer ${options.apiToken}`) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async (request, reply) => {
    if (!options.acceptingWork()) return reply.code(503).send({ status: "not ready" });
    try {
      await options.repository.ping();
      return { status: "ready" };
    } catch {
      return reply.code(503).send({ status: "not ready" });
    }
  });
  registerScanController(app, options.service);
  return app;
}
