import type { BenchmarkRunConfig } from "./config.js";
import type { CorpusCase } from "./corpus.js";
import { isAbortError, type SchedulerContext } from "./scheduler.js";
import type { BenchmarkCaseResult } from "./store.js";
import type { BenchmarkHttpResponse, BenchmarkTransport } from "./transport.js";

export class BenchmarkTimeoutError extends Error {
  public constructor(readonly kind: "request" | "scan") {
    super(`${kind} deadline exceeded`);
    this.name = "BenchmarkTimeoutError";
  }
}

export async function executeBenchmarkCase(
  testCase: CorpusCase,
  transport: BenchmarkTransport,
  config: BenchmarkRunConfig,
  context: SchedulerContext,
): Promise<BenchmarkCaseResult> {
  const started = context.clock.now();
  let httpStatus: number | undefined;
  let scanId: string | undefined;
  let scanStatus: string | undefined;
  let errorCode: string | undefined;
  let pollCount = 0;
  try {
    const submission = await withTimeout(Math.min(config.requestTimeoutMs, remaining(context)), "request", context, (signal) => transport.submit(testCase, signal));
    httpStatus = submission.status;
    const submissionBody = record(submission.body);
    scanId = stringValue(submissionBody?.scanId);
    if (!testCase.createsJob) {
      const correct = submission.status === 400 && scanId === undefined;
      return result({
        correct,
        failureClass: correct ? undefined : failureForStatus(submission.status),
        details: { jobsCreated: submission.status === 202 ? 1 : 0, cleanupEvidence: "not-applicable" },
      });
    }
    if (submission.status >= 500) {
      return result({ correct: false, failureClass: "infrastructure-error", details: { jobsCreated: 0 } });
    }
    if (submission.status !== 202 || scanId === undefined || stringValue(submissionBody?.status) !== "Queued") {
      return result({ correct: false, failureClass: "product-defect", details: { jobsCreated: submission.status === 202 ? 1 : 0 } });
    }
    const acceptedScanId = scanId;

    const terminal = await withTimeout(Math.min(config.scanTimeoutMs, remaining(context)), "scan", context, async (signal) => (
      context.scans.use(async () => {
        while (true) {
          if (signal.aborted) throw abortError();
          const poll = await withTimeout(Math.min(config.requestTimeoutMs, remaining(context)), "request", context, (pollSignal) => transport.poll(acceptedScanId, pollSignal), signal);
          pollCount += 1;
          if (poll.status >= 500) return { response: poll, infrastructure: true };
          if (poll.status !== 200) return { response: poll, infrastructure: false };
          const body = record(poll.body);
          const status = stringValue(body?.status);
          if (status === "Finished" || status === "Failed") return { response: poll, infrastructure: false };
          if (status !== "Queued" && status !== "Scanning") return { response: poll, infrastructure: false };
          await context.clock.sleep(Math.min(1_000, remaining(context)), signal);
        }
      })
    ));
    const body = record(terminal.response.body);
    scanStatus = stringValue(body?.status);
    errorCode = stringValue(body?.errorCode);
    if (terminal.infrastructure) {
      return result({ correct: false, failureClass: "infrastructure-error", details: { jobsCreated: 1 } });
    }
    if (terminal.response.status !== 200 || body === undefined) {
      return result({ correct: false, failureClass: "product-defect", details: { jobsCreated: 1 } });
    }
    if (testCase.expectedOutcome === "accepted-finished" && scanStatus === "Finished") {
      const findings = body.criticalVulnerabilities;
      const validFindings = Array.isArray(findings) && findings.every(validCriticalFinding);
      return result({
        correct: validFindings,
        failureClass: validFindings ? undefined : "product-defect",
        details: { jobsCreated: 1, findingsCount: Array.isArray(findings) ? findings.length : null, cleanupEvidence: "not-observable" },
      });
    }
    if (testCase.expectedOutcome === "accepted-clone-failed" && scanStatus === "Failed" && errorCode === "CLONE_FAILED") {
      return result({ correct: true, details: { jobsCreated: 1, expectedFailure: true, cleanupEvidence: "not-observable" } });
    }
    const infrastructure = testCase.expectedOutcome === "accepted-finished" && scanStatus === "Failed" && ["CLONE_FAILED", "CLONE_TIMEOUT"].includes(errorCode ?? "");
    return result({ correct: false, failureClass: infrastructure ? "infrastructure-error" : "product-defect", details: { jobsCreated: 1, cleanupEvidence: "not-observable" } });
  } catch (error) {
    if (context.signal.aborted || context.clock.now() >= context.deadline) {
      return result({ correct: false, skipReason: "interrupted-in-flight", details: { jobsCreated: scanId === undefined ? 0 : 1, interrupted: true } });
    }
    if (error instanceof BenchmarkTimeoutError) {
      return result({ correct: false, failureClass: error.kind === "scan" ? "timeout-scan" : "timeout-request", details: { jobsCreated: scanId === undefined ? 0 : 1 } });
    }
    if (isAbortError(error)) {
      return result({ correct: false, skipReason: "interrupted-in-flight", details: { jobsCreated: scanId === undefined ? 0 : 1, interrupted: true } });
    }
    return result({ correct: false, failureClass: "infrastructure-error", details: { jobsCreated: scanId === undefined ? 0 : 1, error: errorMessage(error) } });
  }

  function result(outcome: {
    correct: boolean;
    failureClass?: string;
    skipReason?: string;
    details?: Readonly<Record<string, unknown>>;
  }): BenchmarkCaseResult {
    return {
      caseId: testCase.id,
      ordinal: testCase.ordinal,
      category: testCase.category,
      payloadJson: testCase.body,
      expectation: testCase.expectedOutcome,
      httpStatus,
      scanId,
      scanStatus,
      errorCode,
      latencyMs: started === undefined ? undefined : Math.max(0, context.clock.now() - started),
      terminalLatencyMs: scanStatus === undefined ? undefined : Math.max(0, context.clock.now() - started),
      correct: outcome.correct,
      failureClass: outcome.failureClass,
      skipReason: outcome.skipReason,
      details: { pollCount, ...outcome.details },
    };
  }
}

export async function withTimeout<T>(
  milliseconds: number,
  kind: "request" | "scan",
  context: SchedulerContext,
  operation: (signal: AbortSignal) => Promise<T>,
  parentSignal?: AbortSignal,
): Promise<T> {
  if (milliseconds <= 0) throw new BenchmarkTimeoutError(kind);
  const controller = new AbortController();
  const timerController = new AbortController();
  const abort = () => controller.abort();
  const signals = parentSignal === undefined || parentSignal === context.signal ? [context.signal] : [context.signal, parentSignal];
  for (const signal of signals) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener("abort", abort, { once: true });
  }
  let timer: Promise<never> | undefined;
  try {
    timer = context.clock.sleep(milliseconds, timerController.signal).then(() => {
      controller.abort();
      throw new BenchmarkTimeoutError(kind);
    });
    return await Promise.race([operation(controller.signal), timer]);
  } finally {
    for (const signal of signals) signal.removeEventListener("abort", abort);
    timerController.abort();
    void timer?.catch(() => undefined);
  }
}

function remaining(context: SchedulerContext): number {
  return Math.max(0, context.deadline - context.clock.now());
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function validCriticalFinding(value: unknown): boolean {
  const finding = record(value);
  return finding !== undefined
    && finding.Severity === "CRITICAL"
    && typeof finding.VulnerabilityID === "string"
    && typeof finding.PkgName === "string"
    && typeof finding.InstalledVersion === "string"
    && (typeof finding.FixedVersion === "string" || finding.FixedVersion === null)
    && (typeof finding.Title === "string" || finding.Title === null);
}

function failureForStatus(status: number): string {
  return status >= 500 ? "infrastructure-error" : "product-defect";
}

function abortError(): Error {
  const error = new Error("Benchmark execution aborted");
  error.name = "AbortError";
  return error;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
