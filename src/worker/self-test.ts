import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { ScanRepository } from "../persistence/scan-repository.js";
import { parseReport } from "./parse-report.js";

export async function runFixtureSelfTest(
  reportPath: string,
  repository: ScanRepository,
  logger: Logger,
): Promise<void> {
  const id = randomUUID();
  await repository.createJob({ id, repositoryUrl: "https://github.com/fixture/local" });
  const job = await repository.claimQueuedJob();
  if (!job) throw new Error("could not claim fixture self-test job");
  try {
    const stored = await parseReport({ scanId: id, reportPath }, repository, logger);
    await repository.transitionStatus(id, "Finished");
    const finished = await repository.getJob(id);
    if (!finished || finished.vulnerabilities.length !== stored) {
      throw new Error("stored finding count does not match parsed finding count");
    }
    logger.info(
      { scanId: id, stored, memory: process.memoryUsage() },
      "fixture memory self-test completed",
    );
  } catch (error) {
    await repository.transitionStatus(
      id,
      "Failed",
      error instanceof Error ? error.message : String(error),
    );
    throw error;
  }
}
