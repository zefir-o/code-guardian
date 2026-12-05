import helmet from "@fastify/helmet";
import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import { createServer } from "node:http";
import type { WebServer } from "../service/ports/web-server.js";
import type { ReadinessService } from "../service/readiness-service.js";
import type { ScanService } from "../service/scan-service.js";
import { HTTP_LISTEN_BACKLOG, HTTP_MAX_BODY_BYTES, HTTP_MAX_CONNECTIONS } from "./http-limits.js";
import { registerGraphqlController } from "./graphql-controller.js";
import { registerScanController } from "./scan-controller.js";

export { HTTP_MAX_BODY_BYTES, HTTP_MAX_CONNECTIONS } from "./http-limits.js";

interface HttpServerOptions {
  service: ScanService;
  readiness: ReadinessService;
  logger: FastifyBaseLogger;
  apiToken?: string;
}

export async function buildHttpServer(options: HttpServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    loggerInstance: options.logger,
    bodyLimit: HTTP_MAX_BODY_BYTES,
    forceCloseConnections: "idle",
    return503OnClosing: true,
    serverFactory: (handler) => {
      const server = createServer(handler);
      server.maxConnections = HTTP_MAX_CONNECTIONS;
      server.maxRequestsPerSocket = 1;
      return server;
    },
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
  });
  await app.register(helmet);

  app.addHook("onRequest", async (request, reply) => {
    const publicHealth = request.method === "GET" && request.url.split("?")[0] === "/health";
    if (options.apiToken && !publicHealth && request.headers.authorization !== `Bearer ${options.apiToken}`) {
      return reply.code(401).send({ error: "unauthorized" });
    }
  });

  app.get("/health", async () => ({ status: "ok" }));
  app.get("/ready", async (request, reply) => {
    if (!(await options.readiness.isReady())) return reply.code(503).send({ status: "not ready" });
    return { status: "ready" };
  });
  registerScanController(app, options.service);
  registerGraphqlController(app, options.service);
  return app;
}

export class FastifyWebServer implements WebServer {
  private app: FastifyInstance | undefined;
  private closing: Promise<void> | undefined;

  constructor(private readonly options: HttpServerOptions) {}

  async listen(port: number): Promise<void> {
    this.app = await buildHttpServer(this.options);
    await this.app.listen({ host: "0.0.0.0", port, backlog: HTTP_LISTEN_BACKLOG });
  }

  close(): Promise<void> {
    if (!this.app) return Promise.resolve();
    this.closing ??= this.app.close();
    return this.closing;
  }

  forceClose(): void {
    this.app?.server.closeAllConnections();
  }
}
