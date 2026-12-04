import { Prisma, type Vulnerability } from "@prisma/client";
import {
  CRITICAL_VULNERABILITY_OVERHEAD_BYTES,
  criticalVulnerabilitySizeBytes,
} from "../../domain/critical-vulnerability.js";
import type { CriticalVulnerability } from "../../domain/scan.js";
import type { FindingPage, FindingStore } from "../../service/ports/finding-store.js";
import type { PrismaStoreClient } from "./prisma-store-client.js";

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
    private readonly maxPageBytes = FINDING_PAGE_BYTES,
  ) {
    if (!Number.isInteger(maxPageBytes) || maxPageBytes < 1) {
      throw new Error("finding page byte limit must be positive");
    }
  }

  async appendBatch(scanId: string, findings: readonly CriticalVulnerability[]): Promise<void> {
    for (let offset = 0; offset < findings.length; offset += BATCH_SIZE) {
      const batch = findings.slice(offset, offset + BATCH_SIZE);
      await this.prisma.vulnerability.createMany({
        data: batch.map((finding) => ({ jobId: scanId, ...finding })),
      });
    }
  }

  async getPage(scanId: string, cursor: string | undefined, limit: number): Promise<FindingPage> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("finding page limit must be positive");
    const cursorId = cursor === undefined ? undefined : Number(cursor);
    if (cursorId !== undefined && (!Number.isSafeInteger(cursorId) || cursorId < 1)) {
      throw new Error("invalid finding cursor");
    }
    const cursorPredicate = cursorId === undefined ? Prisma.empty : Prisma.sql`AND "id" > ${cursorId}`;
    const rows = await this.prisma.$queryRaw<Vulnerability[]>`
      WITH "candidates" AS (
        SELECT
          "id", "jobId", "VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Title", "Severity",
          COALESCE(
            SUM("findingBytes") OVER (
              ORDER BY "id" ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ),
            0
          ) AS "previousBytes"
        FROM (
          SELECT
            "id", "jobId", "VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Title", "Severity",
            ${CRITICAL_VULNERABILITY_OVERHEAD_BYTES}
              + COALESCE(LENGTH(CAST("VulnerabilityID" AS BLOB)), 0)
              + COALESCE(LENGTH(CAST("PkgName" AS BLOB)), 0)
              + COALESCE(LENGTH(CAST("InstalledVersion" AS BLOB)), 0)
              + COALESCE(LENGTH(CAST("FixedVersion" AS BLOB)), 0)
              + COALESCE(LENGTH(CAST("Title" AS BLOB)), 0)
              + COALESCE(LENGTH(CAST("Severity" AS BLOB)), 0)
            AS "findingBytes"
          FROM "vulnerabilities"
          WHERE "jobId" = ${scanId} ${cursorPredicate}
        )
      )
      SELECT "id", "jobId", "VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Title", "Severity"
      FROM "candidates"
      WHERE "previousBytes" < ${this.maxPageBytes}
      ORDER BY "id" ASC
      LIMIT ${limit}
    `;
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
    return this.prisma.vulnerability.count({ where: { jobId: scanId } });
  }
}
