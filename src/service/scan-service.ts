import { randomUUID } from "node:crypto";
import type { Logger } from "pino";
import type { CriticalVulnerability, ScanStatus } from "../domain/scan.js";
import type { ScanRepository } from "../persistence/scan-repository.js";

export interface ScanSubmission {
  scanId: string;
  status: "Queued";
}

export interface ScanResult {
  scanId: string;
  status: ScanStatus;
  error?: string;
  criticalVulnerabilities?: CriticalVulnerability[];
}

export class ScanService {
  constructor(
    private readonly repository: ScanRepository,
    private readonly logger: Logger,
  ) {}

  async submitScan(repositoryUrl: string): Promise<ScanSubmission> {
    const job = await this.repository.createJob({ id: randomUUID(), repositoryUrl });
    this.logger.info({ scanId: job.id, repositoryUrl }, "scan queued");
    return { scanId: job.id, status: "Queued" };
  }

  async getScan(scanId: string): Promise<ScanResult | undefined> {
    const job = await this.repository.getJob(scanId);
    if (!job) return undefined;
    return {
      scanId: job.id,
      status: job.status,
      ...(job.status === "Failed" && job.error ? { error: job.error } : {}),
      ...(job.status === "Finished" ? { criticalVulnerabilities: job.vulnerabilities } : {}),
    };
  }
}
