import type { ScanStatus } from "../../domain/scan.js";

export interface AuditEventInput {
  scanId: string;
  status: ScanStatus;
  error?: string;
}

export interface AuditTrail {
  record(event: AuditEventInput): Promise<void>;
}
