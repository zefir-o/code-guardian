import type { AuditTrail } from "./audit-trail.js";
import type { JobStore } from "./job-store.js";

export interface ScanTransaction {
  jobs: JobStore;
  audit: AuditTrail;
}

export interface ScanUnitOfWork {
  run<T>(work: (transaction: ScanTransaction) => Promise<T>): Promise<T>;
}
