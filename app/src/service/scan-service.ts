import { RepositoryUrlPolicy } from "../domain/repository-url.js";
import type { CriticalVulnerability, ScanErrorCode, ScanStatus } from "../domain/scan.js";
import { InvalidRepositoryUrlError } from "./errors.js";
import { OperationGate } from "./operation-gate.js";
import type { FindingStore } from "./ports/finding-store.js";
import type { IdGenerator } from "./ports/id-generator.js";
import type { JobStore } from "./ports/job-store.js";
import type { Logger } from "./ports/logger.js";
import type { ScanUnitOfWork } from "./ports/unit-of-work.js";
import { ScanSubmissionBatcher, type ScanSubmission } from "./scan-submission-batcher.js";

export type { ScanSubmission } from "./scan-submission-batcher.js";

const FINDING_PAGE_SIZE = 500;

export interface ScanPageOptions {
  limit?: number;
  cursor?: string;
}

export interface ScanMetadataResult {
  scanId: string;
  status: Exclude<ScanStatus, "Finished">;
  errorCode?: ScanErrorCode;
  error?: string;
}

export interface FinishedScanMetadataResult {
  scanId: string;
  status: "Finished";
}

export type ScanMetadata = ScanMetadataResult | FinishedScanMetadataResult;

export interface FinishedScanResult {
  scanId: string;
  status: "Finished";
  criticalVulnerabilities: AsyncIterable<CriticalVulnerability>;
}

export interface FinishedScanPageResult {
  scanId: string;
  status: "Finished";
  criticalVulnerabilities: CriticalVulnerability[];
  nextCursor?: string;
}

export type ScanResult = ScanMetadataResult | FinishedScanResult | FinishedScanPageResult;

export class ScanService {
  private readonly shutdownController = new AbortController();

  constructor(
    private readonly jobs: JobStore,
    private readonly findings: FindingStore,
    unitOfWork: ScanUnitOfWork,
    logger: Logger,
    generateId: IdGenerator,
    private readonly readOperations = new OperationGate(16),
    private readonly submissions = new ScanSubmissionBatcher(unitOfWork, generateId, logger),
    private readonly repositoryUrls = new RepositoryUrlPolicy(),
  ) {}

  async submitScan(repositoryUrl: string): Promise<ScanSubmission> {
    const validation = this.repositoryUrls.validate(repositoryUrl);
    if ("error" in validation) throw new InvalidRepositoryUrlError(validation.error);
    return this.submissions.submit(validation.repositoryUrl);
  }

  shutdown(): void {
    this.submissions.stop();
    this.shutdownController.abort();
  }

  async getScanMetadata(scanId: string, signal?: AbortSignal): Promise<ScanMetadata | undefined> {
    const operationSignal = this.operationSignal(signal);
    const job = await this.readOperations.run(() => this.jobs.getJob(scanId), operationSignal);
    if (!job) return undefined;
    return {
      scanId: job.id,
      status: job.status,
      ...(job.status === "Failed" && job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.status === "Failed" && job.error ? { error: job.error } : {}),
    };
  }

  async getScan(scanId: string, page?: ScanPageOptions, signal?: AbortSignal): Promise<ScanResult | undefined> {
    const operationSignal = this.operationSignal(signal);
    const job = await this.readOperations.run(() => this.jobs.getJob(scanId), operationSignal);
    if (!job) return undefined;
    if (job.status === "Finished") {
      if (page) {
        const result = await this.readOperations.run(
          () => this.findings.getPage(scanId, page.cursor, page.limit ?? FINDING_PAGE_SIZE),
          operationSignal,
        );
        return {
          scanId: job.id,
          status: "Finished",
          criticalVulnerabilities: result.findings,
          ...(result.nextCursor ? { nextCursor: result.nextCursor } : {}),
        };
      }
      return {
        scanId: job.id,
        status: "Finished",
        criticalVulnerabilities: this.iterateFindings(scanId, operationSignal),
      };
    }
    return {
      scanId: job.id,
      status: job.status,
      ...(job.status === "Failed" && job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.status === "Failed" && job.error ? { error: job.error } : {}),
    };
  }

  private operationSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal ? AbortSignal.any([signal, this.shutdownController.signal]) : this.shutdownController.signal;
  }

  private async *iterateFindings(scanId: string, signal?: AbortSignal): AsyncGenerator<CriticalVulnerability> {
    let cursor: string | undefined;
    do {
      const page = await this.readOperations.run(
        () => this.findings.getPage(scanId, cursor, FINDING_PAGE_SIZE),
        signal,
      );
      for (const finding of page.findings) {
        signal?.throwIfAborted();
        yield finding;
        signal?.throwIfAborted();
      }
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }
}
