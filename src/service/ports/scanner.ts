export interface ScanInput {
  scanId: string;
  sourceDir: string;
  reportPath: string;
  signal?: AbortSignal;
}

export interface Scanner {
  scan(input: ScanInput): Promise<void>;
}

export interface ScannerAvailability {
  waitUntilAvailable(signal?: AbortSignal): Promise<void>;
}
