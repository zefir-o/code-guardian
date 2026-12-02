import { validateGithubRepositoryUrl } from "../domain/repository-url.js";
import type { CriticalVulnerability, ScanErrorCode, ScanStatus } from "../domain/scan.js";
import { InvalidRepositoryUrlError } from "./errors.js";
import type { FindingStore } from "./ports/finding-store.js";
import type { IdGenerator } from "./ports/id-generator.js";
import type { JobStore } from "./ports/job-store.js";
import type { Logger } from "./ports/logger.js";
import type { ScanUnitOfWork } from "./ports/unit-of-work.js";

const FINDING_PAGE_SIZE = 500;

export interface ScanSubmission {
  scanId: string;
  status: "Queued";
}

export interface ScanMetadataResult {
  scanId: string;
  status: Exclude<ScanStatus, "Finished">;
  errorCode?: ScanErrorCode;
  error?: string;
}

export interface FinishedScanResult {
  scanId: string;
  status: "Finished";
  criticalVulnerabilities: AsyncIterable<CriticalVulnerability>;
}

export type ScanResult = ScanMetadataResult | FinishedScanResult;

export class ScanService {
  constructor(
    private readonly jobs: JobStore,
    private readonly findings: FindingStore,
    private readonly unitOfWork: ScanUnitOfWork,
    private readonly logger: Logger,
    private readonly generateId: IdGenerator,
  ) {}

  async submitScan(repositoryUrl: string): Promise<ScanSubmission> {
    const validation = validateGithubRepositoryUrl(repositoryUrl);
    if ("error" in validation) throw new InvalidRepositoryUrlError(validation.error);
    const job = await this.unitOfWork.run(async ({ jobs, audit }) => {
      const created = await jobs.createJob({ id: this.generateId(), repositoryUrl: validation.repositoryUrl });
      await audit.record({ scanId: created.id, status: "Queued" });
      return created;
    });
    this.logger.info("scan queued", { scanId: job.id, repositoryUrl: validation.repositoryUrl });
    return { scanId: job.id, status: "Queued" };
  }

  async getScan(scanId: string): Promise<ScanResult | undefined> {
    const job = await this.jobs.getJob(scanId);
    if (!job) return undefined;
    if (job.status === "Finished") {
      return { scanId: job.id, status: "Finished", criticalVulnerabilities: this.iterateFindings(scanId) };
    }
    return {
      scanId: job.id,
      status: job.status,
      ...(job.status === "Failed" && job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.status === "Failed" && job.error ? { error: job.error } : {}),
    };
  }

  private async *iterateFindings(scanId: string): AsyncGenerator<CriticalVulnerability> {
    let cursor: string | undefined;
    do {
      const page = await this.findings.getPage(scanId, cursor, FINDING_PAGE_SIZE);
      for (const finding of page.findings) yield finding;
      cursor = page.nextCursor;
    } while (cursor !== undefined);
  }
}
