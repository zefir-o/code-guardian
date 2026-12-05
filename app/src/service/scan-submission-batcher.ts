import { ScanSubmissionClosedError, ScanSubmissionOverloadError } from "./errors.js";
import type { IdGenerator } from "./ports/id-generator.js";
import type { Logger } from "./ports/logger.js";
import type { ScanUnitOfWork } from "./ports/unit-of-work.js";

const SUBMISSION_BATCH_SIZE = 100;
const MAX_QUEUED_JOBS = 100_000;

export interface ScanSubmission {
  scanId: string;
  status: "Queued";
}

interface PendingSubmission {
  repositoryUrl: string;
  resolve: (submission: ScanSubmission) => void;
  reject: (error: unknown) => void;
}

export class ScanSubmissionBatcher {
  private readonly pending: PendingSubmission[] = [];
  private scheduled = false;
  private writing: Promise<void> = Promise.resolve();
  private occupied = 0;
  private accepting = true;

  constructor(
    private readonly unitOfWork: ScanUnitOfWork,
    private readonly generateId: IdGenerator,
    private readonly logger: Logger,
    private readonly batchSize = SUBMISSION_BATCH_SIZE,
    private readonly maxPendingSubmissions = 1_024,
    private readonly maxQueuedJobs = MAX_QUEUED_JOBS,
  ) {
    if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error("submission batch size must be positive");
    if (!Number.isInteger(maxPendingSubmissions) || maxPendingSubmissions < 1) {
      throw new Error("maximum pending submissions must be positive");
    }
    if (!Number.isInteger(maxQueuedJobs) || maxQueuedJobs < 1) {
      throw new Error("maximum queued jobs must be positive");
    }
  }

  submit(repositoryUrl: string): Promise<ScanSubmission> {
    if (!this.accepting) return Promise.reject(new ScanSubmissionClosedError());
    if (this.occupied >= this.maxPendingSubmissions) {
      return Promise.reject(new ScanSubmissionOverloadError());
    }
    this.occupied += 1;
    return new Promise<ScanSubmission>((resolve, reject) => {
      this.pending.push({ repositoryUrl, resolve, reject });
      this.schedule();
    });
  }

  stop(): void {
    if (!this.accepting) return;
    this.accepting = false;
    const pending = this.pending.splice(0);
    this.occupied -= pending.length;
    for (const request of pending) request.reject(new ScanSubmissionClosedError());
  }

  async drain(): Promise<void> {
    await this.writing;
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.flush();
    });
  }

  private flush(): void {
    const batch = this.pending.splice(0, this.batchSize);
    if (batch.length === 0) return;
    this.writing = this.writing.then(() => this.write(batch));
    if (this.pending.length > 0) this.schedule();
  }

  private async write(batch: readonly PendingSubmission[]): Promise<void> {
    if (!this.accepting) {
      for (const request of batch) request.reject(new ScanSubmissionClosedError());
      this.occupied -= batch.length;
      return;
    }
    try {
      const submissions = await this.unitOfWork.run(async ({ jobs, audit }) => {
        const created: ScanSubmission[] = [];
        let queuedJobs = await jobs.countQueued();
        for (const request of batch) {
          if (queuedJobs >= this.maxQueuedJobs) throw new ScanSubmissionOverloadError();
          const job = await jobs.createJob({ id: this.generateId(), repositoryUrl: request.repositoryUrl });
          await audit.record({ scanId: job.id, status: "Queued" });
          created.push({ scanId: job.id, status: "Queued" });
          queuedJobs += 1;
        }
        return created;
      });
      if (submissions.length !== batch.length) throw new Error("submission transaction returned an incomplete batch");
      batch.forEach((request, index) => {
        const submission = submissions[index];
        if (!submission) return;
        request.resolve(submission);
        this.logger.info("scan queued", { scanId: submission.scanId, repositoryUrl: request.repositoryUrl });
      });
    } catch (error) {
      for (const request of batch) request.reject(error);
    } finally {
      this.occupied -= batch.length;
    }
  }
}
