import type { Logger } from "pino";
import type { ScanRepository } from "./scan-repository.js";

export async function recoverInterruptedJobs(
  repository: ScanRepository,
  logger: Logger,
): Promise<void> {
  const recovered = await repository.recoverInterruptedJobs();
  if (recovered > 0) {
    logger.warn({ recovered }, "marked interrupted scans as failed after restart");
  }
}
