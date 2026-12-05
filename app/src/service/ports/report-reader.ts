export interface ReportReader {
  readVulnerabilities(reportPath: string, signal?: AbortSignal): AsyncIterable<unknown>;
}
