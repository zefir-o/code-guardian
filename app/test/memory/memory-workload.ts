import { StreamJsonReportReader } from "../../src/infrastructure/report/stream-json-report-reader.js";
import { ReportProcessingService } from "../../src/service/report-processing.js";
import type { FindingStore } from "../../src/service/ports/finding-store.js";
import { silentLogger } from "../helpers/factories.js";
import { EXPECTED_MEMORY_CRITICAL, generateMemoryReport } from "./report-generator.js";

class MemoryFindingStore implements FindingStore {
  storedCount = 0;
  maxBatchSize = 0;
  peakHeapUsed = 0;
  readonly batchHeapUsed: number[] = [];

  sample(): void {
    this.peakHeapUsed = Math.max(this.peakHeapUsed, process.memoryUsage().heapUsed);
  }

  async appendBatch(_scanId: string, findings: readonly import("../../src/domain/scan.js").CriticalVulnerability[]): Promise<void> {
    for (const finding of findings) {
      if (finding.Severity !== "CRITICAL") throw new Error("non-critical finding reached the store");
    }
    this.storedCount += findings.length;
    this.maxBatchSize = Math.max(this.maxBatchSize, findings.length);
    this.sample();
    this.batchHeapUsed.push(process.memoryUsage().heapUsed);
  }

  async getPage(): Promise<never> {
    throw new Error("memory workload must not retain or page findings");
  }

  async count(): Promise<number> {
    return this.storedCount;
  }
}

async function main(): Promise<void> {
  const reportPath = process.argv[2];
  if (!reportPath) throw new Error("report path is required");
  const store = new MemoryFindingStore();
  await generateMemoryReport(reportPath, () => store.sample());
  const generationPeakHeapUsed = store.peakHeapUsed;
  store.peakHeapUsed = 0;
  const service = new ReportProcessingService(new StreamJsonReportReader(), store, silentLogger);
  const parsedCount = await service.process("memory-regression", reportPath);
  store.sample();
  const processingPeakHeapUsed = store.peakHeapUsed;
  if (parsedCount !== EXPECTED_MEMORY_CRITICAL || store.storedCount !== EXPECTED_MEMORY_CRITICAL) {
    throw new Error(`wrong CRITICAL count: parsed=${parsedCount}, stored=${store.storedCount}`);
  }
  if (store.maxBatchSize > 500) throw new Error(`batch limit exceeded: ${store.maxBatchSize}`);
  process.stdout.write(`${JSON.stringify({
    parsedCount,
    storedCount: store.storedCount,
    maxBatchSize: store.maxBatchSize,
    peakHeapUsed: Math.max(generationPeakHeapUsed, processingPeakHeapUsed),
    generationPeakHeapUsed,
    processingPeakHeapUsed,
    batchHeapUsed: store.batchHeapUsed,
    maxRss: process.resourceUsage().maxRSS * 1024,
  })}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
});
