import type { FindingStore } from "../../app/dist/service/ports/finding-store.js";
import type { Logger } from "../../app/dist/service/ports/logger.js";
import type { ReportProcessingService } from "../../app/dist/service/report-processing.js";
import type { ScanLifecycle } from "../../app/dist/service/scan-lifecycle.js";
import type { ScanService } from "../../app/dist/service/scan-service.js";

export async function runFixtureSelfTest(
  reportPath: string,
  service: ScanService,
  lifecycle: ScanLifecycle,
  reports: ReportProcessingService,
  findings: FindingStore,
  logger: Logger,
): Promise<void> {
  const { scanId } = await service.submitScan("https://github.com/fixture/local");
  const job = await lifecycle.claimQueuedJobById(scanId);
  if (!job) throw new Error("could not claim fixture self-test job");
  try {
    const stored = await reports.process(scanId, reportPath);
    await lifecycle.transitionStatus(scanId, { status: "Finished" });
    const persisted = await findings.count(scanId);
    if (persisted !== stored) {
      throw new Error(`stored finding count does not match parsed finding count: ${persisted} != ${stored}`);
    }
    logger.info("fixture memory self-test completed", { scanId, stored, memory: process.memoryUsage() });
  } catch (error) {
    await lifecycle.transitionStatus(scanId, {
      status: "Failed",
      failure: {
        code: "REPORT_PROCESSING_FAILED",
        message: error instanceof Error ? error.message : String(error),
      },
    });
    throw error;
  }
}
