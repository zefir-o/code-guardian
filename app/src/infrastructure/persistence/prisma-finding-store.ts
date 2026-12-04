import type { Vulnerability } from "../../generated/prisma/client.js";
import { criticalVulnerabilitySizeBytes } from "../../domain/critical-vulnerability.js";
import type { CriticalVulnerability } from "../../domain/scan.js";
import type { FindingPage, FindingStore } from "../../service/ports/finding-store.js";
import type { FindingPageQuery } from "./finding-page-query.js";
import { runStoreOperation, type PrismaStoreClient } from "./prisma-store-client.js";
import { releasePrismaDebugHistory } from "./release-prisma-debug-history.js";

const BATCH_SIZE = 500;
export const FINDING_PAGE_BYTES = 1024 ** 2;

function toFinding(finding: Vulnerability): CriticalVulnerability {
  return {
    VulnerabilityID: finding.VulnerabilityID,
    PkgName: finding.PkgName,
    InstalledVersion: finding.InstalledVersion,
    FixedVersion: finding.FixedVersion,
    Title: finding.Title,
    Severity: "CRITICAL",
  };
}

export class PrismaFindingStore implements FindingStore {
  constructor(
    private readonly prisma: PrismaStoreClient,
    private readonly pageQuery: FindingPageQuery,
    private readonly maxPageBytes = FINDING_PAGE_BYTES,
  ) {
    if (!Number.isInteger(maxPageBytes) || maxPageBytes < 1) {
      throw new Error("finding page byte limit must be positive");
    }
  }

  async appendBatch(scanId: string, findings: readonly CriticalVulnerability[]): Promise<void> {
    for (let offset = 0; offset < findings.length; offset += BATCH_SIZE) {
      const batch = findings.slice(offset, offset + BATCH_SIZE);
      try {
        await runStoreOperation(this.prisma, (client) => client.vulnerability.createMany({
          data: batch.map((finding) => ({ jobId: scanId, ...finding })),
        }));
      } finally {
        releasePrismaDebugHistory();
      }
    }
  }

  async getPage(scanId: string, cursor: string | undefined, limit: number): Promise<FindingPage> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("finding page limit must be positive");
    const cursorId = cursor === undefined ? undefined : Number(cursor);
    if (cursorId !== undefined && (!Number.isSafeInteger(cursorId) || cursorId < 1)) {
      throw new Error("invalid finding cursor");
    }
    const rows = await this.pageQuery.execute(scanId, cursorId, limit, this.maxPageBytes);
    const findings = rows.map(toFinding);
    const pageBytes = findings.reduce((total, finding) => total + criticalVulnerabilitySizeBytes(finding), 0);
    const last = rows.at(-1);
    return {
      findings,
      ...((rows.length === limit || pageBytes >= this.maxPageBytes) && last
        ? { nextCursor: String(last.id) }
        : {}),
    };
  }

  async count(scanId: string): Promise<number> {
    return runStoreOperation(
      this.prisma,
      (client) => client.vulnerability.count({ where: { jobId: scanId } }),
    );
  }
}
