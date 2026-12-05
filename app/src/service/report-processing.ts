import {
  criticalVulnerabilityFromUnknown,
  criticalVulnerabilitySizeBytes,
  isCriticalVulnerabilityRecord,
} from "../domain/critical-vulnerability.js";
import type { CriticalVulnerability } from "../domain/scan.js";
import type { FindingStore } from "./ports/finding-store.js";
import type { Logger } from "./ports/logger.js";
import type { ReportReader } from "./ports/report-reader.js";

const BATCH_SIZE = 500;
export const FINDING_BATCH_BYTES = 1024 ** 2;

export class ReportProcessingService {
  constructor(
    private readonly reader: ReportReader,
    private readonly findings: FindingStore,
    private readonly logger: Logger,
    private readonly batchSize = BATCH_SIZE,
    private readonly maxBatchBytes = FINDING_BATCH_BYTES,
  ) {
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("finding batch size must be positive");
    if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < 1) {
      throw new Error("finding batch byte limit must be positive");
    }
  }

  async process(scanId: string, reportPath: string, signal?: AbortSignal): Promise<number> {
    signal?.throwIfAborted();
    this.logger.info("report parsing started", { scanId, reportPath });
    let batch: CriticalVulnerability[] = [];
    let batchBytes = 0;
    let stored = 0;
    let skippedMalformedCritical = 0;
    const flush = async (): Promise<void> => {
      signal?.throwIfAborted();
      if (batch.length === 0) return;
      await this.findings.appendBatch(scanId, batch, signal);
      signal?.throwIfAborted();
      stored += batch.length;
      batch = [];
      batchBytes = 0;
    };
    for await (const value of this.reader.readVulnerabilities(reportPath, signal)) {
      signal?.throwIfAborted();
      const finding = criticalVulnerabilityFromUnknown(value);
      if (!finding) {
        if (isCriticalVulnerabilityRecord(value)) skippedMalformedCritical += 1;
        continue;
      }
      const findingBytes = criticalVulnerabilitySizeBytes(finding);
      if (findingBytes > this.maxBatchBytes) {
        throw new Error(
          `retained CRITICAL finding exceeds the ${this.maxBatchBytes}-byte batch budget (${findingBytes} bytes)`,
        );
      }
      if (batch.length > 0 && (batch.length >= this.batchSize || batchBytes + findingBytes > this.maxBatchBytes)) {
        await flush();
      }
      batch.push(finding);
      batchBytes += findingBytes;
      if (batch.length >= this.batchSize || batchBytes >= this.maxBatchBytes) await flush();
    }
    await flush();
    this.logger.info("report parsing completed", { scanId, stored, skippedMalformedCritical });
    return stored;
  }
}
