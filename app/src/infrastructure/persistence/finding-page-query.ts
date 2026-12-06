export interface StoredVulnerability {
  id: number;
  jobId: string;
  VulnerabilityID: string;
  PkgName: string;
  InstalledVersion: string;
  FixedVersion: string | null;
  Title: string | null;
  Severity: string;
}

export interface FindingPageQuery {
  execute(
    scanId: string,
    cursor: number | undefined,
    limit: number,
    maxPageBytes: number,
  ): Promise<StoredVulnerability[]>;
}
