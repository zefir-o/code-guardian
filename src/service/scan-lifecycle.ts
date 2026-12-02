import type { ScanJob, ScanStatus } from "../domain/scan.js";
import type { ScanUnitOfWork } from "./ports/unit-of-work.js";

export class ScanLifecycle {
  constructor(private readonly unitOfWork: ScanUnitOfWork) {}

  async claimQueuedJob(): Promise<ScanJob | undefined> {
    return this.unitOfWork.run(async ({ jobs, audit }) => {
      const queued = await jobs.findNextQueued();
      if (!queued) return undefined;
      const claimed = await jobs.updateStatus(queued.id, "Scanning", undefined, "Queued");
      if (!claimed) return undefined;
      await audit.record({ scanId: claimed.id, status: "Scanning" });
      return claimed;
    });
  }

  async transitionStatus(id: string, status: ScanStatus, error?: string): Promise<void> {
    await this.unitOfWork.run(async ({ jobs, audit }) => {
      const updated = await jobs.updateStatus(id, status, error);
      if (!updated) throw new Error(`scan job not found: ${id}`);
      await audit.record({ scanId: id, status, error });
    });
  }

  async recoverInterruptedJobs(): Promise<number> {
    return this.unitOfWork.run(async ({ jobs, audit }) => {
      const stale = await jobs.listByStatus("Scanning");
      for (const job of stale) {
        const updated = await jobs.updateStatus(job.id, "Failed", "service restarted", "Scanning");
        if (!updated) continue;
        await audit.record({ scanId: job.id, status: "Failed", error: "service restarted" });
      }
      return stale.length;
    });
  }
}
