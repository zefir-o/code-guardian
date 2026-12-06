import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { loadConfig } from "../../app/dist/config/env.js";
import { createPinoLogger, PinoLogger } from "../../app/dist/infrastructure/logging/pino-logger.js";
import { SqliteFindingStore } from "../../app/dist/infrastructure/persistence/sqlite-finding-store.js";
import { SqliteJobStore } from "../../app/dist/infrastructure/persistence/sqlite-job-store.js";
import { SqliteUnitOfWork } from "../../app/dist/infrastructure/persistence/sqlite-unit-of-work.js";
import { SqliteFindingPageQuery } from "../../app/dist/infrastructure/persistence/sqlite-finding-page-query.js";
import { StreamJsonReportReader } from "../../app/dist/infrastructure/report/stream-json-report-reader.js";
import { OperationGate } from "../../app/dist/service/operation-gate.js";
import { ReportProcessingService } from "../../app/dist/service/report-processing.js";
import { ScanLifecycle } from "../../app/dist/service/scan-lifecycle.js";
import { ScanService } from "../../app/dist/service/scan-service.js";
import { ScanSubmissionBatcher } from "../../app/dist/service/scan-submission-batcher.js";
import { runFixtureSelfTest } from "./fixture-self-test.ts";
import { withTemporarySqliteDatabase } from "./temporary-sqlite-database.ts";

async function main(): Promise<void> {
  const report = process.argv[2];
  if (!report) throw new Error("self-test requires a Trivy JSON report path");
  const config = loadConfig();
  const logger = new PinoLogger(createPinoLogger(config.logLevel));
  await withTemporarySqliteDatabase(logger, async (database) => {
    const jobs = new SqliteJobStore(database);
    const findings = new SqliteFindingStore(database, new SqliteFindingPageQuery(database));
    const unitOfWork = new SqliteUnitOfWork(database);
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
    );
    const reports = new ReportProcessingService(
      new StreamJsonReportReader(config.reportMaxVulnerabilityBytes),
      findings,
      logger,
    );
    await runFixtureSelfTest(resolve(report), service, lifecycle, reports, findings, logger);
  });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
