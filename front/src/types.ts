// API DTO source of truth: app/src/service/scan-service.ts,
// app/src/service/scan-submission-batcher.ts, and app/src/domain/scan.ts.
export interface CriticalVulnerability {
  VulnerabilityID: string;
  PkgName: string;
  InstalledVersion: string;
  FixedVersion: string | null;
  Title: string | null;
  Severity: "CRITICAL";
}

export interface ScanSubmission {
  scanId: string;
  status: "Queued";
}

export interface ScanPage {
  limit: number;
  cursor?: string;
}

export type ScanResponse =
  | { scanId: string; status: "Queued" | "Scanning" }
  | { scanId: string; status: "Failed"; errorCode?: string; error?: string }
  | {
      scanId: string;
      status: "Finished";
      criticalVulnerabilities: CriticalVulnerability[];
      nextCursor?: string;
    };

export interface ScanHistoryEntry {
  repositoryUrl: string;
  scan: ScanResponse;
}
