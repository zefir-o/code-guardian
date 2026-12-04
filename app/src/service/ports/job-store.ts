import type { ScanFailure, ScanJob, ScanStatus } from "../../domain/scan.js";

export interface CreateJobInput {
  id: string;
  repositoryUrl: string;
}

export type JobStatusUpdate =
  | { status: Exclude<ScanStatus, "Failed"> }
  | { status: "Failed"; failure: ScanFailure };

export interface JobStore {
  createJob(input: CreateJobInput): Promise<ScanJob>;
  countQueued(): Promise<number>;
  getJob(id: string): Promise<ScanJob | undefined>;
  findNextQueued(): Promise<ScanJob | undefined>;
  listByStatus(status: ScanStatus, limit: number): Promise<ScanJob[]>;
  updateStatus(
    id: string,
    update: JobStatusUpdate,
    expectedStatus?: ScanStatus,
  ): Promise<ScanJob | undefined>;
  ping(): Promise<void>;
}
