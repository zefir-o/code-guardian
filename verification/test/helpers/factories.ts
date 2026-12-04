import type { CriticalVulnerability, ScanJob } from "../../../app/dist/domain/scan.js";
import type { Logger } from "../../../app/dist/service/ports/logger.js";

export function createFinding(overrides: Partial<CriticalVulnerability> = {}): CriticalVulnerability {
  return {
    VulnerabilityID: "CVE-2026-0001",
    PkgName: "example-package",
    InstalledVersion: "1.0.0",
    FixedVersion: "1.0.1",
    Title: "Example critical vulnerability",
    Severity: "CRITICAL",
    ...overrides,
  };
}

export function createJob(overrides: Partial<ScanJob> = {}): ScanJob {
  const timestamp = new Date("2026-01-01T00:00:00.000Z");
  return {
    id: "scan-1",
    repositoryUrl: "https://github.com/OWASP/NodeGoat",
    status: "Queued",
    errorCode: null,
    error: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

export interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

export function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
