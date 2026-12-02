import type {
  CriticalVulnerability,
  ScanJob,
  ScanJobWithFindings,
  ScanStatus,
} from "../domain/scan.js";

export interface CreateJobInput {
  id: string;
  repositoryUrl: string;
}

export interface ScanRepository {
  createJob(input: CreateJobInput): Promise<ScanJob>;
  claimQueuedJob(): Promise<ScanJob | undefined>;
  transitionStatus(id: string, status: ScanStatus, error?: string): Promise<void>;
  insertVulnerabilities(jobId: string, findings: readonly CriticalVulnerability[]): Promise<void>;
  getJob(id: string): Promise<ScanJobWithFindings | undefined>;
  recoverInterruptedJobs(): Promise<number>;
  ping(): Promise<void>;
}
