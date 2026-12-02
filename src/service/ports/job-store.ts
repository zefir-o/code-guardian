import type { ScanJob, ScanStatus } from "../../domain/scan.js";

export interface CreateJobInput {
  id: string;
  repositoryUrl: string;
}

export interface JobStore {
  createJob(input: CreateJobInput): Promise<ScanJob>;
  getJob(id: string): Promise<ScanJob | undefined>;
  findNextQueued(): Promise<ScanJob | undefined>;
  listByStatus(status: ScanStatus): Promise<ScanJob[]>;
  updateStatus(
    id: string,
    status: ScanStatus,
    error?: string,
    expectedStatus?: ScanStatus,
  ): Promise<ScanJob | undefined>;
  ping(): Promise<void>;
}
