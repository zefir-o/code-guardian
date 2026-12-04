import { Prisma, type Vulnerability } from "../../generated/prisma/client.js";
import { CRITICAL_VULNERABILITY_OVERHEAD_BYTES } from "../../domain/critical-vulnerability.js";
import type { FindingPageQuery } from "./finding-page-query.js";
import { runStoreOperation, type PrismaStoreClient } from "./prisma-store-client.js";

export class SqliteFindingPageQuery implements FindingPageQuery {
  constructor(private readonly prisma: PrismaStoreClient) {}

  async execute(
    scanId: string,
    cursor: number | undefined,
    limit: number,
    maxPageBytes: number,
  ): Promise<Vulnerability[]> {
    const cursorPredicate = cursor === undefined ? Prisma.empty : Prisma.sql`AND "id" > ${cursor}`;
    return runStoreOperation(
      this.prisma,
      (client) => client.$queryRaw<Vulnerability[]>`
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
      WHERE "previousBytes" < ${maxPageBytes}
      ORDER BY "id" ASC
      LIMIT ${limit}
    `,
    );
  }
}
