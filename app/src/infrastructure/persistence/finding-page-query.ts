import type { Vulnerability } from "../../generated/prisma/client.js";

export interface FindingPageQuery {
  execute(
    scanId: string,
    cursor: number | undefined,
    limit: number,
    maxPageBytes: number,
  ): Promise<Vulnerability[]>;
}
