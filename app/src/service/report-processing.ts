import {
  criticalVulnerabilityFromUnknown,
  isCriticalVulnerabilityRecord,
} from "../domain/critical-vulnerability.js";
import type { CriticalVulnerability } from "../domain/scan.js";
import type { FindingStore } from "./ports/finding-store.js";
import type { Logger } from "./ports/logger.js";
import type { ReportReader } from "./ports/report-reader.js";

const BATCH_SIZE = 500;

export class ReportProcessingService {
  constructor(
    private readonly reader: ReportReader,
    private readonly findings: FindingStore,
    private readonly logger: Logger,
    private readonly batchSize = BATCH_SIZE,
  ) {}

  async process(scanId: string, reportPath: string): Promise<number> {
    this.logger.info("report parsing started", { scanId, reportPath });
    let batch: CriticalVulnerability[] = [];
    let stored = 0;
    let skippedMalformedCritical = 0;
    for await (const value of this.reader.readVulnerabilities(reportPath)) {
      const finding = criticalVulnerabilityFromUnknown(value);
      if (!finding) {
        if (isCriticalVulnerabilityRecord(value)) skippedMalformedCritical += 1;
        continue;
      }
      batch.push(finding);
      if (batch.length >= this.batchSize) {
        await this.findings.appendBatch(scanId, batch);
        stored += batch.length;
        batch = [];
      }
    }
    if (batch.length > 0) {
      await this.findings.appendBatch(scanId, batch);
      stored += batch.length;
    }
    this.logger.info("report parsing completed", { scanId, stored, skippedMalformedCritical });
    return stored;
  }
}
