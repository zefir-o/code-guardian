import type { ScanJob } from "../domain/scan.js";
import type { JobStatusUpdate } from "./ports/job-store.js";
import type { ScanUnitOfWork } from "./ports/unit-of-work.js";

const RECOVERY_BATCH_SIZE = 100;

export class ScanLifecycle {
  constructor(private readonly unitOfWork: ScanUnitOfWork) {}

  async claimQueuedJob(): Promise<ScanJob | undefined> {
    return this.unitOfWork.run(async ({ jobs, audit }) => {
      const queued = await jobs.findNextQueued();
      if (!queued) return undefined;
      const claimed = await jobs.updateStatus(queued.id, { status: "Scanning" }, "Queued");
      if (!claimed) return undefined;
      await audit.record({ scanId: claimed.id, status: "Scanning" });
      return claimed;
    });
  }

  async claimQueuedJobById(id: string): Promise<ScanJob | undefined> {
    return this.unitOfWork.run(async ({ jobs, audit }) => {
      const queued = await jobs.getJob(id);
      if (queued?.status !== "Queued") return undefined;
      const claimed = await jobs.updateStatus(id, { status: "Scanning" }, "Queued");
      if (!claimed) return undefined;
      await audit.record({ scanId: claimed.id, status: "Scanning" });
      return claimed;
    });
  }

  async transitionStatus(id: string, update: JobStatusUpdate): Promise<void> {
    await this.unitOfWork.run(async ({ jobs, audit }) => {
      const updated = await jobs.updateStatus(id, update);
      if (!updated) throw new Error(`scan job not found: ${id}`);
      await audit.record({
        scanId: id,
        status: update.status,
        error: update.status === "Failed" ? update.failure.message : undefined,
      });
    });
  }

  async recoverInterruptedJobs(): Promise<number> {
    let recovered = 0;
    while (true) {
      const batch = await this.unitOfWork.run(async ({ jobs, audit }) => {
        const stale = await jobs.listByStatus("Scanning", RECOVERY_BATCH_SIZE);
        let updatedCount = 0;
        for (const job of stale) {
          const failure = { code: "SERVICE_RESTARTED", message: "service restarted" } as const;
          const updated = await jobs.updateStatus(job.id, { status: "Failed", failure }, "Scanning");
          if (!updated) continue;
          await audit.record({ scanId: job.id, status: "Failed", error: failure.message });
          updatedCount += 1;
        }
        return { listed: stale.length, updated: updatedCount };
      });
      recovered += batch.updated;
      if (batch.listed < RECOVERY_BATCH_SIZE) return recovered;
    }
  }
}
