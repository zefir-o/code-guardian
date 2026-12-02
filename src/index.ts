import { PrismaClient } from "@prisma/client";
import type { FastifyInstance } from "fastify";
import { resolve } from "node:path";
import { loadConfig } from "./config/env.js";
import { createLogger } from "./config/logger.js";
import { buildHttpServer } from "./controller/http-server.js";
import { PrismaScanRepository } from "./persistence/prisma-scan-repository.js";
import { recoverInterruptedJobs } from "./persistence/startup-recovery.js";
import { LocalTrivyScanner } from "./scanner/local-trivy-scanner.js";
import type { Scanner } from "./scanner/scanner.js";
import { TrivyServerPool } from "./scanner/server-pool.js";
import { ServerTrivyScanner } from "./scanner/server-trivy-scanner.js";
import { ScanService } from "./service/scan-service.js";
import { ScanPipeline } from "./worker/scan-pipeline.js";
import { runFixtureSelfTest } from "./worker/self-test.js";
import { WorkerPool } from "./worker/worker-pool.js";

export async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const prisma = new PrismaClient();
  const repository = new PrismaScanRepository(prisma);
  await recoverInterruptedJobs(repository, logger);

  const selfTestIndex = process.argv.indexOf("--self-test");
  if (selfTestIndex >= 0) {
    const report = process.argv[selfTestIndex + 1];
    if (!report) throw new Error("--self-test requires a Trivy JSON report path");
    try {
      await runFixtureSelfTest(resolve(report), repository, logger);
    } finally {
      await prisma.$disconnect();
    }
    return;
  }

  let serverPool: TrivyServerPool | undefined;
  let workers: WorkerPool | undefined;
  let app: FastifyInstance | undefined;
  try {
    let scanner: Scanner;
    if (config.trivyMode === "server") {
      serverPool = new TrivyServerPool(config.trivyServers, logger);
      await serverPool.start();
      scanner = new ServerTrivyScanner(serverPool, logger, config.trivyToken);
    } else {
      scanner = new LocalTrivyScanner(logger);
    }

    const pipeline = new ScanPipeline(repository, scanner, logger);
    workers = new WorkerPool(config.scanWorkers, repository, pipeline, logger, serverPool);
    const service = new ScanService(repository, logger);
    app = await buildHttpServer({
      service,
      repository,
      logger,
      apiToken: config.apiToken,
      acceptingWork: () => workers?.acceptingWork ?? false,
    });
    workers.start();
    await app.listen({ host: "0.0.0.0", port: config.port });
    logger.info({ port: config.port, workers: config.scanWorkers }, "Code Guardian is ready");

    let shuttingDown = false;
    const shutdown = (signal: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      void (async () => {
        logger.info({ signal }, "graceful shutdown started");
        await Promise.all([workers?.stop(), app?.close()]);
        serverPool?.stop();
        await prisma.$disconnect();
        logger.info("graceful shutdown completed");
      })().catch((error: unknown) => {
        logger.error({ error: error instanceof Error ? error.message : String(error) }, "shutdown failed");
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    if (workers) await workers.stop();
    serverPool?.stop();
    if (app) await app.close();
    await prisma.$disconnect();
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Startup error: ${message}`);
  process.exitCode = 1;
});
