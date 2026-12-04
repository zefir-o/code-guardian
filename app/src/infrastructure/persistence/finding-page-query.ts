import type { Vulnerability } from "@prisma/client";

export interface FindingPageQuery {
  execute(
    scanId: string,
    cursor: number | undefined,
    limit: number,
    maxPageBytes: number,
  ): Promise<Vulnerability[]>;
}
