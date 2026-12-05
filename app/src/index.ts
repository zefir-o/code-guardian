import { randomUUID } from "node:crypto";
import { loadConfig } from "./config/env.js";
import { FastifyWebServer } from "./controller/http-server.js";
import { RepositoryUrlPolicy } from "./domain/repository-url.js";
import { NodeWorkspaceManager } from "./infrastructure/filesystem/node-workspace-manager.js";
import { GitRepositoryCloner } from "./infrastructure/git/git-repository-cloner.js";
import { createPinoLogger, PinoLogger } from "./infrastructure/logging/pino-logger.js";
import { createPrismaClient } from "./infrastructure/persistence/create-prisma-client.js";
import { PrismaFindingStore } from "./infrastructure/persistence/prisma-finding-store.js";
import { PrismaJobStore } from "./infrastructure/persistence/prisma-job-store.js";
import { PrismaUnitOfWork } from "./infrastructure/persistence/prisma-unit-of-work.js";
import { SqliteFindingPageQuery } from "./infrastructure/persistence/sqlite-finding-page-query.js";
import { StreamJsonReportReader } from "./infrastructure/report/stream-json-report-reader.js";
import { LocalTrivyScanner } from "./infrastructure/scanner/local-trivy-scanner.js";
import { AlwaysAvailableScanner, TrivyServerAvailability } from "./infrastructure/scanner/scanner-availability.js";
import { TrivyServerPool } from "./infrastructure/scanner/server-pool.js";
import { ServerTrivyScanner } from "./infrastructure/scanner/server-trivy-scanner.js";
import type { Logger } from "./service/ports/logger.js";
import type { Scanner, ScannerAvailability } from "./service/ports/scanner.js";
import type { WebServer } from "./service/ports/web-server.js";
import { GracefulShutdown } from "./service/graceful-shutdown.js";
import { OperationGate } from "./service/operation-gate.js";
import { ReadinessService } from "./service/readiness-service.js";
import { ReportProcessingService } from "./service/report-processing.js";
import { ScanLifecycle } from "./service/scan-lifecycle.js";
import { ScanService } from "./service/scan-service.js";
import { ScanSubmissionBatcher } from "./service/scan-submission-batcher.js";
import { ScanPipeline } from "./worker/scan-pipeline.js";
import { WorkerPool } from "./worker/worker-pool.js";

export async function main(): Promise<void> {
  const config = loadConfig();
  const fastifyLogger = createPinoLogger(config.logLevel);
  const logger: Logger = new PinoLogger(fastifyLogger);
  const prisma = createPrismaClient();
  let serverPool: TrivyServerPool | undefined;
  let workers: WorkerPool | undefined;
  let app: WebServer | undefined;

  const cleanup = async (): Promise<boolean> => {
    let successful = true;
    const attempt = async (resource: string, action: () => void | Promise<void>): Promise<void> => {
      try {
        await action();
      } catch (error) {
        successful = false;
        logger.error("startup cleanup failed", {
          resource,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    };

    const closing: Promise<void>[] = [];
    if (workers) {
      const currentWorkers = workers;
      closing.push(attempt("workers", () => currentWorkers.stop()));
    }
    if (app) {
      const currentApp = app;
      closing.push(attempt("web server", () => currentApp.close()));
    }
    if (serverPool) {
      const currentServerPool = serverPool;
      closing.push(attempt("Trivy server pool", () => currentServerPool.stop()));
    }
    await Promise.all(closing);
    await attempt("database", () => prisma.$disconnect());
    return successful;
  };

  try {
    const jobs = new PrismaJobStore(prisma);
    const findings = new PrismaFindingStore(prisma, new SqliteFindingPageQuery(prisma));
    const unitOfWork = new PrismaUnitOfWork(prisma);
    const lifecycle = new ScanLifecycle(unitOfWork);
    const submissions = new ScanSubmissionBatcher(
      unitOfWork,
      randomUUID,
      logger,
      undefined,
      config.apiMaxPendingSubmissions,
      config.apiMaxQueuedJobs,
    );
    const service = new ScanService(
      jobs,
      findings,
      unitOfWork,
      logger,
      randomUUID,
      new OperationGate(config.apiConcurrency),
      submissions,
      new RepositoryUrlPolicy(config.repositoryUrlPatterns),
    );
    const reportReader = new StreamJsonReportReader(config.reportMaxVulnerabilityBytes);
    const reports = new ReportProcessingService(reportReader, findings, logger);
    const workspaces = new NodeWorkspaceManager();
    const orphaned = await workspaces.sweepOrphaned();
    logger.info("orphaned workspace sweep completed", { removed: orphaned });
    const recovered = await lifecycle.recoverInterruptedJobs();
    if (recovered > 0) {
      logger.warn("marked interrupted scans as failed after restart", { recovered });
    }

    let scanner: Scanner;
    let availability: ScannerAvailability;
    if (config.trivyMode === "server") {
      serverPool = new TrivyServerPool(config.trivyServers, logger);
      await serverPool.start();
      scanner = new ServerTrivyScanner(serverPool, logger, config.trivyToken);
      availability = new TrivyServerAvailability(serverPool);
    } else {
      scanner = new LocalTrivyScanner(logger);
      availability = new AlwaysAvailableScanner();
    }

    const cloner = new GitRepositoryCloner(
      logger,
      config.cloneTimeoutMs,
      config.cloneMaxBytes,
      undefined,
      undefined,
      undefined,
      config.cloneMaxEntries,
    );
    const pipeline = new ScanPipeline(lifecycle, scanner, workspaces, cloner, reports, logger);
    workers = new WorkerPool(config.scanWorkers, lifecycle, pipeline, logger, availability);
    const readiness = new ReadinessService(jobs, () => workers?.acceptingWork ?? false);
    app = new FastifyWebServer({
      service,
      readiness,
      logger: fastifyLogger,
      apiToken: config.apiToken,
    });
    workers.start();
    await app.listen(config.port);
    logger.info("Code Guardian is ready", { port: config.port, workers: config.scanWorkers });

    const workerPool = workers;
    const webServer = app;
    const gracefulShutdown = new GracefulShutdown({
      stopAdmission: () => service.shutdown(),
      drainSubmissions: () => submissions.drain(),
      stopWorkers: () => workerPool.stop(),
      closeWebServer: () => webServer.close(),
      forceCloseWebServer: () => webServer.forceClose(),
      stopServerPool: () => serverPool?.stop(),
      disconnectDatabase: () => prisma.$disconnect(),
    }, logger, config.shutdownTimeoutMs, () => {
      // Cooperative cancellation is best-effort. A stalled stream, driver, or
      // cleanup operation must not keep the process alive beyond the deadline.
      process.exit(1);
    });

    let shuttingDown = false;
    const shutdown = (signal: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      void gracefulShutdown.shutdown(signal).then((successful) => {
        if (!successful) {
          process.exitCode = 1;
          process.exit(1);
        }
      }).catch((error: unknown) => {
        logger.error("shutdown failed", { error: error instanceof Error ? error.message : String(error) });
        process.exitCode = 1;
      });
    };
    process.once("SIGTERM", () => shutdown("SIGTERM"));
    process.once("SIGINT", () => shutdown("SIGINT"));
  } catch (error) {
    await cleanup();
    throw error;
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Startup error: ${message}`);
  process.exitCode = 1;
});
