export const SCAN_STATUSES = ["Queued", "Scanning", "Finished", "Failed"] as const;
export type ScanStatus = (typeof SCAN_STATUSES)[number];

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
  error: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface ScanJobWithFindings extends ScanJob {
  vulnerabilities: CriticalVulnerability[];
}
