export interface ReportReader {
  readVulnerabilities(reportPath: string): AsyncIterable<unknown>;
}
