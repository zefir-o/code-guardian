import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "../service/ports/logger.js";
import type { ScannerAvailability } from "../service/ports/scanner.js";
import type { ScanLifecycle } from "../service/scan-lifecycle.js";
import type { ScanPipeline } from "./scan-pipeline.js";

export class WorkerPool {
  private readonly controller = new AbortController();
  private readonly workers: Promise<void>[] = [];
  private running = false;
  private activeScans = 0;

  constructor(
    private readonly size: number,
    private readonly lifecycle: ScanLifecycle,
    private readonly pipeline: ScanPipeline,
    private readonly logger: Logger,
    private readonly availability: ScannerAvailability,
    private readonly wait: (milliseconds: number, signal?: AbortSignal) => Promise<void> =
      (milliseconds, signal) => delay(milliseconds, undefined, { signal }),
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    for (let index = 0; index < this.size; index += 1) {
      this.workers.push(this.loop(index));
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.controller.abort();
    await Promise.all(this.workers);
  }

  get acceptingWork(): boolean {
    return this.running && !this.controller.signal.aborted;
  }

  get activeCount(): number {
    return this.activeScans;
  }

  private async loop(workerId: number): Promise<void> {
    const signal = this.controller.signal;
    while (this.running) {
      try {
        await this.pipeline.retryPendingFailures();
        if (!this.running || signal.aborted) break;
        await this.availability.waitUntilAvailable(signal);
        if (!this.running || signal.aborted) break;
        const job = await this.lifecycle.claimQueuedJob();
        if (!job) {
          await this.wait(250, signal);
          continue;
        }
        this.activeScans += 1;
        this.logger.info("job claimed", { workerId, scanId: job.id, activeScans: this.activeScans });
        try {
          await this.pipeline.run(job, signal);
        } catch (error) {
          this.logger.error("worker could not complete job", {
            workerId,
            scanId: job.id,
            error: error instanceof Error ? error.message : String(error),
          });
        } finally {
          this.activeScans -= 1;
        }
      } catch (error) {
        if (signal.aborted) break;
        this.logger.error("worker loop error", {
          workerId,
          error: error instanceof Error ? error.message : String(error),
        });
        await this.wait(1000).catch(() => undefined);
      }
    }
  }
}
