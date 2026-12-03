import type { CorpusCase } from "./corpus.js";
import { skippedRealScanResult } from "./corpus.js";
import type { BenchmarkCaseResult } from "./store.js";

export class RealScanAllowance {
  private granted: number;

  public constructor(readonly limit: number, initiallyGranted = 0) {
    if (!Number.isInteger(limit) || limit < 0 || !Number.isInteger(initiallyGranted) || initiallyGranted < 0 || initiallyGranted > limit) {
      throw new Error("Invalid real-scan allowance");
    }
    this.granted = initiallyGranted;
  }

  public evaluate(testCase: CorpusCase): "execute" | "skipped-real-scan-limit" {
    if (!testCase.createsJob) return "execute";
    if (this.granted >= this.limit) return "skipped-real-scan-limit";
    this.granted += 1;
    return "execute";
  }

  public get grantedCount(): number {
    return this.granted;
  }
}

export function skippedCaseResult(testCase: CorpusCase): BenchmarkCaseResult {
  return {
    caseId: testCase.id,
    ordinal: testCase.ordinal,
    category: testCase.category,
    payloadJson: testCase.body,
    expectation: testCase.expectedOutcome,
    ...skippedRealScanResult(testCase),
    details: { intentional: true, jobsCreated: 0 },
  };
}
