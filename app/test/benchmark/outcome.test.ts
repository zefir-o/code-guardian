import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import pino from "pino";
import type { FastifyInstance } from "fastify";

import { corpusCaseAt, generateCorpus, type CorpusCase } from "../../benchmark/corpus.js";
import { executeBenchmarkCase } from "../../benchmark/outcome.js";
import { Semaphore, type BenchmarkClock, type SchedulerContext } from "../../benchmark/scheduler.js";
import type { BenchmarkHttpResponse, BenchmarkTransport } from "../../benchmark/transport.js";
import { buildHttpServer } from "../../src/controller/http-server.js";
import { validateGithubRepositoryUrl } from "../../src/domain/repository-url.js";
import { InvalidRepositoryUrlError } from "../../src/service/errors.js";
import type { ReadinessService } from "../../src/service/readiness-service.js";
import type { ScanResult, ScanService } from "../../src/service/scan-service.js";
import { benchmarkConfig } from "../helpers/benchmark.js";
import { createFinding } from "../helpers/factories.js";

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

class InjectionTransport implements BenchmarkTransport {
  public constructor(private readonly app: FastifyInstance) {}
  public async submit(testCase: CorpusCase): Promise<BenchmarkHttpResponse> {
    const response = await this.app.inject({ method: "POST", url: "/api/scan", headers: { "content-type": "application/json" }, body: testCase.body });
    return { status: response.statusCode, body: JSON.parse(response.body) as unknown };
  }
  public async poll(scanId: string): Promise<BenchmarkHttpResponse> {
    const response = await this.app.inject({ method: "GET", url: `/api/scan/${scanId}` });
    return { status: response.statusCode, body: JSON.parse(response.body) as unknown };
  }
  public async health(): Promise<BenchmarkHttpResponse> {
    const response = await this.app.inject({ method: "GET", url: "/health" });
    return { status: response.statusCode, body: JSON.parse(response.body) as unknown };
  }
}

async function outcomeServer(t: TestContext, resultFor: (scanId: string) => ScanResult): Promise<{ transport: BenchmarkTransport; submissions: () => number }> {
  let submissions = 0;
  const service = {
    async submitScan(repositoryUrl: string) {
      const validation = validateGithubRepositoryUrl(repositoryUrl);
      if ("error" in validation) throw new InvalidRepositoryUrlError(validation.error);
      submissions += 1;
      return { scanId: `scan-${submissions}`, status: "Queued" as const };
    },
    async getScan(scanId: string) { return resultFor(scanId); },
  } as ScanService;
  const readiness = { async isReady() { return true; } } as ReadinessService;
  const app = await buildHttpServer({ service, readiness, logger: pino({ level: "silent" }) });
  t.after(() => app.close());
  return { transport: new InjectionTransport(app), submissions: () => submissions };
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
  } as unknown as ScanResult;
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
