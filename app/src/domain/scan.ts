export const SCAN_STATUSES = ["Queued", "Scanning", "Finished", "Failed"] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

export const SCAN_ERROR_CODES = [
  "CLONE_TIMEOUT",
  "CLONE_SIZE_EXCEEDED",
  "CLONE_FAILED",
  "SCAN_TIMEOUT",
  "SCAN_FAILED",
  "REPORT_PROCESSING_FAILED",
  "DISK_FULL",
  "WORKSPACE_PREPARATION_FAILED",
  "WORKSPACE_CLEANUP_FAILED",
  "SCAN_ABORTED",
  "SERVICE_RESTARTED",
  "SELF_TEST_FAILED",
] as const;
export type ScanErrorCode = (typeof SCAN_ERROR_CODES)[number];

export interface ScanFailure {
  code: ScanErrorCode;
  message: string;
}

export interface CriticalVulnerability {
  VulnerabilityID: string;
  PkgName: string;
  InstalledVersion: string;
  FixedVersion: string | null;
  Title: string | null;
  Severity: "CRITICAL";
}

export interface ScanJob {
  id: string;
  repositoryUrl: string;
  status: ScanStatus;
  errorCode: ScanErrorCode | null;
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}
