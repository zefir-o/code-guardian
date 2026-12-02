import type { Vulnerability } from "@prisma/client";
import type { CriticalVulnerability } from "../../domain/scan.js";
import type { FindingPage, FindingStore } from "../../service/ports/finding-store.js";
import type { PrismaStoreClient } from "./prisma-store-client.js";

const BATCH_SIZE = 500;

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
  constructor(private readonly prisma: PrismaStoreClient) {}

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
    const rows = await this.prisma.vulnerability.findMany({
      where: { jobId: scanId, ...(cursorId === undefined ? {} : { id: { gt: cursorId } }) },
      orderBy: { id: "asc" },
      take: limit,
    });
    const last = rows.at(-1);
    return {
      findings: rows.map(toFinding),
      ...(rows.length === limit && last ? { nextCursor: String(last.id) } : {}),
    };
  }

  async count(scanId: string): Promise<number> {
    return this.prisma.vulnerability.count({ where: { jobId: scanId } });
  }
}
