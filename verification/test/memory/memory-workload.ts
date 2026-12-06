import { SqliteFindingStore } from "../../../app/dist/infrastructure/persistence/sqlite-finding-store.js";
import { SqliteJobStore } from "../../../app/dist/infrastructure/persistence/sqlite-job-store.js";
import { SqliteFindingPageQuery } from "../../../app/dist/infrastructure/persistence/sqlite-finding-page-query.js";
import { withTemporarySqliteDatabase } from "../../src/temporary-sqlite-database.js";
import { StreamJsonReportReader } from "../../../app/dist/infrastructure/report/stream-json-report-reader.js";
import { criticalVulnerabilitySizeBytes } from "../../../app/dist/domain/critical-vulnerability.js";
import type { CriticalVulnerability } from "../../../app/dist/domain/scan.js";
import { FINDING_BATCH_BYTES, ReportProcessingService } from "../../../app/dist/service/report-processing.js";
import type { FindingStore } from "../../../app/dist/service/ports/finding-store.js";
import { silentLogger } from "../helpers/factories.js";
import { EXPECTED_MEMORY_CRITICAL, generateMemoryReport } from "./report-generator.js";

class MemorySampler {
  peakHeapUsed = 0;
  readonly batchHeapUsed: number[] = [];

  sample(): void {
    this.peakHeapUsed = Math.max(this.peakHeapUsed, process.memoryUsage().heapUsed);
  }
}

class MeasuringFindingStore implements FindingStore {
  storedCount = 0;
  maxBatchSize = 0;
  maxBatchBytes = 0;

  constructor(
    private readonly delegate: FindingStore,
    private readonly sampler: MemorySampler,
  ) {}

  async appendBatch(scanId: string, findings: readonly CriticalVulnerability[]): Promise<void> {
    let batchBytes = 0;
    for (const finding of findings) {
      if (finding.Severity !== "CRITICAL") throw new Error("non-critical finding reached the store");
      batchBytes += criticalVulnerabilitySizeBytes(finding);
    }
    await this.delegate.appendBatch(scanId, findings);
    this.storedCount += findings.length;
    this.maxBatchSize = Math.max(this.maxBatchSize, findings.length);
    this.maxBatchBytes = Math.max(this.maxBatchBytes, batchBytes);
    this.sampler.sample();
    this.sampler.batchHeapUsed.push(process.memoryUsage().heapUsed);
  }

  async getPage(): Promise<never> {
    throw new Error("memory workload must not retain or page findings");
  }

  async count(scanId: string): Promise<number> {
    return this.delegate.count(scanId);
  }
}

async function main(): Promise<void> {
  const reportPath = process.argv[2];
  if (!reportPath) throw new Error("report path is required");
  const sampler = new MemorySampler();
  await generateMemoryReport(reportPath, () => sampler.sample());
  const generationPeakHeapUsed = sampler.peakHeapUsed;
  sampler.peakHeapUsed = 0;

  const metrics = await withTemporarySqliteDatabase(silentLogger, async (database) => {
    const scanId = "memory-regression";
    await new SqliteJobStore(database).createJob({ id: scanId, repositoryUrl: "https://github.com/OWASP/NodeGoat" });
    const persistentStore = new SqliteFindingStore(database, new SqliteFindingPageQuery(database));
    const store = new MeasuringFindingStore(persistentStore, sampler);
    const service = new ReportProcessingService(new StreamJsonReportReader(), store, silentLogger);
    const parsedCount = await service.process(scanId, reportPath);
    sampler.sample();
    const storedCount = await store.count(scanId);
    if (parsedCount !== EXPECTED_MEMORY_CRITICAL || storedCount !== EXPECTED_MEMORY_CRITICAL) {
      throw new Error(`wrong CRITICAL count: parsed=${parsedCount}, stored=${storedCount}`);
    }
    if (store.storedCount !== EXPECTED_MEMORY_CRITICAL) {
      throw new Error(`wrong delegated CRITICAL count: ${store.storedCount}`);
    }
    if (store.maxBatchSize > 500) throw new Error(`batch limit exceeded: ${store.maxBatchSize}`);
    if (store.maxBatchBytes > FINDING_BATCH_BYTES) throw new Error(`batch byte limit exceeded: ${store.maxBatchBytes}`);
    return {
      parsedCount,
      storedCount,
      maxBatchSize: store.maxBatchSize,
      maxBatchBytes: store.maxBatchBytes,
      peakHeapUsed: Math.max(generationPeakHeapUsed, sampler.peakHeapUsed),
      generationPeakHeapUsed,
      processingPeakHeapUsed: sampler.peakHeapUsed,
      batchHeapUsed: sampler.batchHeapUsed,
      maxRss: process.resourceUsage().maxRSS * 1024,
    };
  });
  process.stdout.write(`${JSON.stringify(metrics)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
