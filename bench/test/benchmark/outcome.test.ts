import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { corpusCaseAt, generateCorpus, type CorpusCase } from "../../src/corpus.js";
import { executeBenchmarkCase } from "../../src/outcome.js";
import { Semaphore, type BenchmarkClock, type SchedulerContext } from "../../src/scheduler.js";
import { HttpBenchmarkTransport, type BenchmarkHttpResponse, type BenchmarkTransport } from "../../src/transport.js";
import { benchmarkConfig } from "../helpers/benchmark.js";

interface OutcomeResult {
  readonly scanId: string;
  readonly status: string;
  readonly criticalVulnerabilities?: AsyncIterable<unknown>;
  readonly errorCode?: string;
  readonly error?: string;
}

function createFinding() {
  return {
    VulnerabilityID: "CVE-2026-0001",
    PkgName: "example-package",
    InstalledVersion: "1.0.0",
    FixedVersion: "1.0.1",
    Title: "Example critical vulnerability",
    Severity: "CRITICAL",
  };
}

class OutcomeClock implements BenchmarkClock {
  public time = 0;
  private timers: Array<{ at: number; resolve: () => void; reject: (error: Error) => void; signal?: AbortSignal; onAbort?: () => void }> = [];

  public now(): number { return this.time; }

  public sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<void>((resolve, reject) => {
      const timer: { at: number; resolve: () => void; reject: (error: Error) => void; signal?: AbortSignal; onAbort?: () => void } = {
        at: this.time + milliseconds,
        resolve,
        reject,
        signal,
      };
      timer.onAbort = () => {
        this.timers = this.timers.filter((candidate) => candidate !== timer);
        reject(abortError());
      };
      signal?.addEventListener("abort", timer.onAbort, { once: true });
      this.timers.push(timer);
    });
  }

  public async advance(milliseconds: number): Promise<void> {
    this.time += milliseconds;
    const due = this.timers.filter((timer) => timer.at <= this.time);
    this.timers = this.timers.filter((timer) => timer.at > this.time);
    for (const timer of due) {
      if (timer.onAbort !== undefined) timer.signal?.removeEventListener("abort", timer.onAbort);
      timer.resolve();
    }
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

async function outcomeServer(_t: TestContext, resultFor: (scanId: string) => OutcomeResult): Promise<{ transport: BenchmarkTransport; submissions: () => number }> {
  let submissions = 0;
  const transport: BenchmarkTransport = {
    async submit(testCase: CorpusCase): Promise<BenchmarkHttpResponse> {
      if (!testCase.createsJob) return { status: 400, body: { error: "invalid repository URL" } };
      submissions += 1;
      return { status: 202, body: { scanId: `scan-${submissions}`, status: "Queued" } };
    },
    async poll(scanId: string): Promise<BenchmarkHttpResponse> {
      const result = resultFor(scanId);
      const findings: unknown[] = [];
      if (result.criticalVulnerabilities !== undefined) {
        for await (const finding of result.criticalVulnerabilities) findings.push(finding);
      }
      return { status: 200, body: { ...result, criticalVulnerabilities: findings } };
    },
    async health(): Promise<BenchmarkHttpResponse> {
      return { status: 200, body: { status: "ok" } };
    },
  };
  return { transport, submissions: () => submissions };
}

function context(clock = new OutcomeClock()): SchedulerContext {
  return { clock, scans: new Semaphore(2), signal: new AbortController().signal, deadline: clock.now() + 60_000 };
}

function realScanCase(category: "github-valid" | "github-nonexistent"): CorpusCase {
  const testCase = Array.from({ length: 2 }, (_, ordinal) => corpusCaseAt({ seed: 1, count: 2, version: "v1", profile: "real-scan" }, ordinal))
    .find((candidate) => candidate.category === category);
  assert.ok(testCase);
  return testCase;
}

test("every non-job corpus category receives expected HTTP 400 without service submissions", async (t) => {
  const { transport, submissions } = await outcomeServer(t, () => { throw new Error("unexpected poll"); });
  const cases = generateCorpus({ seed: 1, count: 130, version: "v1" }).filter((testCase) => !testCase.createsJob);
  for (const testCase of cases) {
    const result = await executeBenchmarkCase(testCase, transport, benchmarkConfig(), context());
    assert.equal(result.correct, true, `${testCase.category}: ${JSON.stringify(result.details)}`);
    assert.equal(result.httpStatus, 400, testCase.category);
  }
  assert.equal(submissions(), 0);
});

test("Finished findings and nonexistent clone failure satisfy expected terminal outcomes", async (t) => {
  const { transport } = await outcomeServer(t, (scanId) => scanId === "scan-1" ? {
    scanId,
    status: "Finished",
    criticalVulnerabilities: (async function*() { yield createFinding(); })(),
  } : { scanId, status: "Failed", errorCode: "CLONE_FAILED", error: "not found" });
  const finished = await executeBenchmarkCase(realScanCase("github-valid"), transport, benchmarkConfig(), context());
  assert.equal(finished.correct, true);
  assert.equal(finished.scanStatus, "Finished");
  assert.deepEqual(finished.details, { pollCount: 1, jobsCreated: 1, findingsCount: 1, cleanupEvidence: "not-observable" });
  const failed = await executeBenchmarkCase(realScanCase("github-nonexistent"), transport, benchmarkConfig(), context());
  assert.equal(failed.correct, true);
  assert.equal(failed.errorCode, "CLONE_FAILED");
});

test("unexpected terminal states and noncritical findings are product defects", async (t) => {
  const unexpected = await outcomeServer(t, (scanId) => ({ scanId, status: "Failed", errorCode: "SCAN_FAILED", error: "scanner" }));
  const failed = await executeBenchmarkCase(realScanCase("github-valid"), unexpected.transport, benchmarkConfig(), context());
  assert.equal(failed.correct, false);
  assert.equal(failed.failureClass, "product-defect");

  const noncriticalResult = {
    scanId: "scan-1",
    status: "Finished",
    criticalVulnerabilities: (async function*() { yield { ...createFinding(), Severity: "HIGH" as const }; })(),
  } as unknown as OutcomeResult;
  const noncritical = await outcomeServer(t, () => noncriticalResult);
  const invalid = await executeBenchmarkCase(realScanCase("github-valid"), noncritical.transport, benchmarkConfig(), context());
  assert.equal(invalid.correct, false);
  assert.equal(invalid.failureClass, "product-defect");
});

test("fake transport and clock distinguish request, scan, and infrastructure failures", async () => {
  const hanging: BenchmarkTransport = {
    submit: () => new Promise<BenchmarkHttpResponse>(() => undefined),
    poll: () => new Promise<BenchmarkHttpResponse>(() => undefined),
    health: async () => ({ status: 200, body: { status: "ok" } }),
  };
  const invalid = corpusCaseAt({ seed: 1, count: 10, version: "v1", profile: "validation" }, 0);
  const requestClock = new OutcomeClock();
  const requestPromise = executeBenchmarkCase(invalid, hanging, benchmarkConfig({ requestTimeoutMs: 50 }), context(requestClock));
  await requestClock.advance(50);
  const requestTimeout = await requestPromise;
  assert.equal(requestTimeout.failureClass, "timeout-request");

  const deadlineClock = new OutcomeClock();
  const deadlinePromise = executeBenchmarkCase(invalid, hanging, benchmarkConfig(), {
    ...context(deadlineClock), deadline: 50,
  });
  await deadlineClock.advance(50);
  const deadlineResult = await deadlinePromise;
  assert.equal(deadlineResult.failureClass, undefined);
  assert.equal(deadlineResult.skipReason, "interrupted-in-flight");

  const queued: BenchmarkTransport = {
    submit: async () => ({ status: 202, body: { scanId: "scan", status: "Queued" } }),
    poll: async () => ({ status: 200, body: { scanId: "scan", status: "Queued" } }),
    health: async () => ({ status: 200, body: { status: "ok" } }),
  };
  const scanClock = new OutcomeClock();
  const scanPromise = executeBenchmarkCase(realScanCase("github-valid"), queued, benchmarkConfig({ scanTimeoutMs: 500 }), context(scanClock));
  await new Promise<void>((resolve) => setImmediate(resolve));
  await scanClock.advance(500);
  const scanTimeout = await scanPromise;
  assert.equal(scanTimeout.failureClass, "timeout-scan");

  const unavailable: BenchmarkTransport = {
    submit: async () => { throw new TypeError("fetch failed"); },
    poll: queued.poll,
    health: queued.health,
  };
  const infrastructure = await executeBenchmarkCase(invalid, unavailable, benchmarkConfig(), context());
  assert.equal(infrastructure.failureClass, "infrastructure-error");
});

test("scan timeout aborts a nested poll that remains pending until cancellation", async () => {
  let pollSignal: AbortSignal | undefined;
  const pending: BenchmarkTransport = {
    submit: async () => ({ status: 202, body: { scanId: "scan", status: "Queued" } }),
    poll: (_scanId, signal) => new Promise<BenchmarkHttpResponse>((_resolve, reject) => {
      pollSignal = signal;
      const abort = () => reject(abortError());
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    }),
    health: async () => ({ status: 200, body: { status: "ok" } }),
  };
  const clock = new OutcomeClock();
  const promise = executeBenchmarkCase(
    realScanCase("github-valid"),
    pending,
    benchmarkConfig({ requestTimeoutMs: 5_000, scanTimeoutMs: 500 }),
    context(clock),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.ok(pollSignal);
  await clock.advance(500);

  const result = await promise;
  assert.equal(result.failureClass, "timeout-scan");
  assert.equal(result.skipReason, undefined);
  assert.equal(result.scanId, "scan");
  assert.equal(pollSignal.aborted, true);
});

test("HTTP transport turns redirects into controlled errors without following them", async (t) => {
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    requests.push(String(input));
    assert.equal(init?.redirect, "error");
    throw new TypeError("fetch failed: redirect mode is error");
  });
  const transport = new HttpBenchmarkTransport("http://127.0.0.1:3000");

  const result = await executeBenchmarkCase(realScanCase("github-valid"), transport, benchmarkConfig(), context());
  assert.equal(result.failureClass, "infrastructure-error");
  assert.equal(result.scanId, undefined);
  assert.deepEqual(requests, ["http://127.0.0.1:3000/api/scan"]);
});
