import { CRITICAL_VULNERABILITY_OVERHEAD_BYTES } from "../../domain/critical-vulnerability.js";
import type { FindingPageQuery, StoredVulnerability } from "./finding-page-query.js";
import { runStoreOperation, type SqliteStoreClient } from "./sqlite-store-client.js";

export class SqliteFindingPageQuery implements FindingPageQuery {
  constructor(private readonly sqlite: SqliteStoreClient) {}

  async execute(
    scanId: string,
    cursor: number | undefined,
    limit: number,
    maxPageBytes: number,
  ): Promise<StoredVulnerability[]> {
    const cursorPredicate = cursor === undefined ? "" : 'AND "id" > ?';
    const parameters = [
      scanId,
      ...(cursor === undefined ? [] : [cursor]),
      limit + 1,
      maxPageBytes,
      limit + 1,
    ];
    return runStoreOperation(this.sqlite, (client) => client.all<StoredVulnerability>(`
      WITH "candidates" AS (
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
        WHERE "jobId" = ? ${cursorPredicate}
        ORDER BY "id" ASC
        LIMIT ?
      ), "measured" AS (
        SELECT
          "candidates".*,
          COALESCE(
            SUM("findingBytes") OVER (
              ORDER BY "id" ASC ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
            ),
            0
          ) AS "previousBytes"
        FROM "candidates"
      )
      SELECT "id", "jobId", "VulnerabilityID", "PkgName", "InstalledVersion", "FixedVersion", "Title", "Severity"
      FROM "measured"
      WHERE "previousBytes" < ?
      ORDER BY "id" ASC
      LIMIT ?
    `, parameters));
  }
}
