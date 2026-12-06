import { criticalVulnerabilitySizeBytes } from "../../domain/critical-vulnerability.js";
import type { CriticalVulnerability } from "../../domain/scan.js";
import type { FindingPage, FindingStore } from "../../service/ports/finding-store.js";
import type { FindingPageQuery, StoredVulnerability } from "./finding-page-query.js";
import { runStoreOperation, type SqliteStoreClient } from "./sqlite-store-client.js";

const BATCH_SIZE = 500;
export const FINDING_PAGE_BYTES = 1024 ** 2;

function toFinding(finding: StoredVulnerability): CriticalVulnerability {
  return {
    VulnerabilityID: finding.VulnerabilityID,
    PkgName: finding.PkgName,
    InstalledVersion: finding.InstalledVersion,
    FixedVersion: finding.FixedVersion,
    Title: finding.Title,
    Severity: "CRITICAL",
  };
}

export class SqliteFindingStore implements FindingStore {
  constructor(
    private readonly sqlite: SqliteStoreClient,
    private readonly pageQuery: FindingPageQuery,
    private readonly maxPageBytes = FINDING_PAGE_BYTES,
  ) {
    if (!Number.isInteger(maxPageBytes) || maxPageBytes < 1) {
      throw new Error("finding page byte limit must be positive");
    }
  }

  async appendBatch(
    scanId: string,
    findings: readonly CriticalVulnerability[],
    signal?: AbortSignal,
  ): Promise<void> {
    for (let offset = 0; offset < findings.length; offset += BATCH_SIZE) {
      signal?.throwIfAborted();
      const batch = findings.slice(offset, offset + BATCH_SIZE);
      const placeholders = batch.map(() => "(?, ?, ?, ?, ?, ?, ?)").join(",");
      const values = batch.flatMap((finding) => [
        scanId,
        finding.VulnerabilityID,
        finding.PkgName,
        finding.InstalledVersion,
        finding.FixedVersion,
        finding.Title,
        finding.Severity,
      ]);
      await runStoreOperation(this.sqlite, (client) => {
        signal?.throwIfAborted();
        const inserted = client.run(
          `INSERT INTO "vulnerabilities"
            ("jobId", "VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Title", "Severity")
            VALUES ${placeholders}`,
          values,
        );
        if (Number(inserted.changes) !== batch.length) {
          throw new Error(`SQLite finding batch wrote ${inserted.changes} of ${batch.length} rows`);
        }
      }, signal);
    }
  }

  async getPage(scanId: string, cursor: string | undefined, limit: number): Promise<FindingPage> {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("finding page limit must be positive");
    const cursorId = cursor === undefined ? undefined : Number(cursor);
    if (cursorId !== undefined && (!Number.isSafeInteger(cursorId) || cursorId < 1)) {
      throw new Error("invalid finding cursor");
    }
    const rows = await this.pageQuery.execute(scanId, cursorId, limit, this.maxPageBytes);
    const findings: CriticalVulnerability[] = [];
    let pageBytes = 0;
    let stoppedEarly = false;
    for (const row of rows) {
      if (findings.length >= limit) {
        stoppedEarly = true;
        break;
      }
      const finding = toFinding(row);
      const findingBytes = criticalVulnerabilitySizeBytes(finding);
      if (findingBytes > this.maxPageBytes) {
        throw new Error(`stored finding exceeds the ${this.maxPageBytes}-byte page budget (${findingBytes} bytes)`);
      }
      if (pageBytes + findingBytes > this.maxPageBytes) {
        stoppedEarly = true;
        break;
      }
      findings.push(finding);
      pageBytes += findingBytes;
    }
    const last = findings.length > 0 ? rows[findings.length - 1] : undefined;
    return {
      findings,
      ...((findings.length === limit || stoppedEarly || pageBytes >= this.maxPageBytes) && last
        ? { nextCursor: String(last.id) }
        : {}),
    };
  }

  async count(scanId: string): Promise<number> {
    return runStoreOperation(this.sqlite, (client) => {
      const row = client.get<{ count: number }>(
        'SELECT COUNT(*) AS "count" FROM "vulnerabilities" WHERE "jobId" = ?',
        [scanId],
      );
      return Number(row?.count ?? 0);
    });
  }
}
