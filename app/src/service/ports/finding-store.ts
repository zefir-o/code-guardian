import type { CriticalVulnerability } from "../../domain/scan.js";

export interface FindingPage {
  findings: CriticalVulnerability[];
  nextCursor?: string;
}

export interface FindingStore {
  appendBatch(
    scanId: string,
    findings: readonly CriticalVulnerability[],
    signal?: AbortSignal,
  ): Promise<void>;
  getPage(scanId: string, cursor: string | undefined, limit: number): Promise<FindingPage>;
  count(scanId: string): Promise<number>;
}
