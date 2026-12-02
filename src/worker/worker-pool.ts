import { setTimeout as delay } from "node:timers/promises";
import type { Logger } from "pino";
import type { ScanRepository } from "../persistence/scan-repository.js";
import type { TrivyServerPool } from "../scanner/server-pool.js";
import type { ScanPipeline } from "./scan-pipeline.js";

export class WorkerPool {
  private readonly controller = new AbortController();
  private readonly workers: Promise<void>[] = [];
  private running = false;
  private activeScans = 0;

  constructor(
    private readonly size: number,
    private readonly repository: ScanRepository,
    private readonly pipeline: ScanPipeline,
    private readonly logger: Logger,
    private readonly serverPool?: TrivyServerPool,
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
        if (this.serverPool) {
          await this.serverPool.waitForHealthy(signal);
        }
        if (signal.aborted) break;
        const job = await this.repository.claimQueuedJob();
        if (!job) {
          await delay(250, undefined, { signal });
          continue;
        }
        this.activeScans += 1;
        this.logger.info({ workerId, scanId: job.id, activeScans: this.activeScans }, "job claimed");
        try {
          await this.pipeline.run(job, signal);
        } catch (error) {
          this.logger.error(
            { workerId, scanId: job.id, error: error instanceof Error ? error.message : String(error) },
            "worker could not complete job",
          );
        } finally {
          this.activeScans -= 1;
        }
      } catch (error) {
        if (signal.aborted) break;
        this.logger.error(
          { workerId, error: error instanceof Error ? error.message : String(error) },
          "worker loop error",
        );
        await delay(1000).catch(() => undefined);
      }
    }
  }
}
