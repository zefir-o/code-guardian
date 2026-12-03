import assert from "node:assert/strict";
import test from "node:test";

import type { CorpusCase } from "../../src/corpus.js";
import { resumeBenchmark, runBenchmark } from "../../src/runner.js";
import type { BenchmarkClock } from "../../src/scheduler.js";
import type { BenchmarkHttpResponse, BenchmarkTransport } from "../../src/transport.js";
import { benchmarkConfig, benchmarkEnvironment, temporaryBenchmarkStore } from "../helpers/benchmark.js";

function transport(onSubmit: (testCase: CorpusCase) => void = () => undefined): BenchmarkTransport {
  return {
    submit: async (testCase) => {
      onSubmit(testCase);
      return testCase.createsJob
        ? { status: 202, body: { scanId: `scan-${testCase.ordinal}`, status: "Queued" } }
        : { status: 400, body: { error: "invalid" } };
    },
    poll: async (scanId) => ({ status: 200, body: { scanId, status: "Failed", errorCode: "CLONE_FAILED", error: "not found" } }),
    health: async (): Promise<BenchmarkHttpResponse> => ({ status: 200, body: { status: "ok" } }),
  };
}

test("runner persists incremental results and independent real-scan skips", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const result = await runBenchmark(benchmarkConfig({ cases: 20, realScans: 1, batchSize: 3 }), {
    store,
    transport: transport(),
    runId: "fixed",
    fatalCondition: async () => null,
  });
  assert.equal(result.state, "Completed", JSON.stringify(result.summary));
  assert.equal(result.exitCode, 0);
  assert.equal(await store.countCases("fixed"), 20);
  const run = await store.getRun("fixed");
  assert.equal(run?.executed, 18);
  assert.equal(run?.skipped, 2);
  assert.equal(run?.nextOrdinal, 20);
  assert.equal(await store.client.benchmarkCase.count({ where: { runId: "fixed", skipReason: "skipped-real-scan-limit" } }), 2);
  assert.equal(result.summary?.jobsCreated, 1);
});

test("interrupted fixed-count run resumes original configuration without duplicate cases or work", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const controller = new AbortController();
  let submissions = 0;
  const config = benchmarkConfig({ profile: "validation", cases: 12, realScans: 0, batchSize: 2, concurrency: 1 });
  const interrupted = await runBenchmark(config, {
    store,
    transport: transport(() => {
      submissions += 1;
      if (submissions === 5) controller.abort();
    }),
    signal: controller.signal,
    runId: "resume-me",
    fatalCondition: async () => null,
  });
  assert.equal(interrupted.state, "Interrupted");
  assert.equal(interrupted.exitCode, 2);
  assert.equal(submissions, 5);
  assert.equal(await store.countCases("resume-me"), 5);
  assert.equal((await store.getRun("resume-me"))?.nextOrdinal, 5);

  const completed = await resumeBenchmark("resume-me", store.databaseUrl, {
    store,
    transport: transport(() => { submissions += 1; }),
    fatalCondition: async () => null,
  });
  assert.equal(completed.state, "Completed", JSON.stringify(completed.summary));
  assert.equal(submissions, 12);
  assert.equal(await store.countCases("resume-me"), 12);
  assert.equal(await store.client.benchmarkCase.groupBy({ by: ["caseId"], _count: { caseId: true }, having: { caseId: { _count: { gt: 1 } } } }).then((groups) => groups.length), 0);
  assert.equal(completed.summary?.requested, 12);
  assert.equal(completed.summary?.executed, 12);
  const rejected = await resumeBenchmark("resume-me", store.databaseUrl, { store, transport: transport() });
  assert.equal(rejected.exitCode, 1);
  assert.equal((await store.getRun("resume-me"))?.state, "Completed");
  assert.equal(submissions, 12);
});

test("resume cannot create a second accepted job after an interrupted real scan", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const controller = new AbortController();
  let submissions = 0;
  const interruptedTransport: BenchmarkTransport = {
    submit: async (testCase) => {
      submissions += 1;
      return { status: 202, body: { scanId: `scan-${testCase.ordinal}`, status: "Queued" } };
    },
    poll: (_scanId, signal) => new Promise<BenchmarkHttpResponse>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(abortError()), { once: true });
      controller.abort();
    }),
    health: async () => ({ status: 200, body: { status: "ok" } }),
  };
  const config = benchmarkConfig({ profile: "real-scan", cases: 2, realScans: 1, batchSize: 1, concurrency: 1 });
  const interrupted = await runBenchmark(config, {
    store,
    transport: interruptedTransport,
    signal: controller.signal,
    runId: "resume-real-scan",
    fatalCondition: async () => null,
  });

  assert.equal(interrupted.state, "Interrupted", JSON.stringify(interrupted.summary));
  assert.equal(submissions, 1);
  assert.equal(await store.countConsumedRealScans("resume-real-scan"), 1);
  const persisted = await store.client.benchmarkCase.findFirst({ where: { runId: "resume-real-scan" } });
  assert.equal(persisted?.skipReason, "interrupted-in-flight");
  assert.equal(persisted?.scanId, "scan-0");

  const resumed = await resumeBenchmark("resume-real-scan", store.databaseUrl, {
    store,
    transport: transport(() => { submissions += 1; }),
    fatalCondition: async () => null,
  });
  assert.equal(resumed.state, "Completed", JSON.stringify(resumed.summary));
  assert.equal(submissions, 1, "the real-scan cap must survive resume");
  assert.equal(resumed.summary?.jobsCreated, 1);
  assert.equal(await store.countCases("resume-real-scan"), 2);
});

test("memory exceedance fails a run even with incomplete samples while inconclusive evidence alone does not", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  for (const scenario of [
    { id: "memory-exceeded", peak: 201n, verdict: "limit-exceeded", state: "CompletedWithFailures", exitCode: 1 },
    { id: "memory-incomplete", peak: 150n, verdict: "inconclusive", state: "Completed", exitCode: 0 },
  ] as const) {
    const sampledTransport: BenchmarkTransport = {
      ...transport(),
      submit: async () => {
        await store.recordResourceSamples(scenario.id, [{
          containerId: "container", timestamp: new Date(0), elapsedMs: 0,
          cgroupPeakBytes: scenario.peak, effectiveLimit: 200n, accountingStatus: "available",
        }, {
          containerId: "container", timestamp: new Date(1_000), elapsedMs: 1_000, accountingStatus: "unavailable",
        }]);
        return { status: 400, body: { error: "invalid" } };
      },
    };
    const result = await runBenchmark(benchmarkConfig({ profile: "validation", cases: 1, realScans: 0, concurrency: 1 }), {
      store,
      transport: sampledTransport,
      runId: scenario.id,
      fatalCondition: async () => null,
    });
    assert.equal(result.state, scenario.state, JSON.stringify(result.summary));
    assert.equal(result.exitCode, scenario.exitCode);
    assert.equal((await store.resourceEvidence(scenario.id)).verdict, scenario.verdict);
  }
});

test("disk-budget and fatal target stops leave durable accurate state", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await runBenchmark(benchmarkConfig({ profile: "validation", cases: 20, realScans: 0, maxDatabaseBytes: 1, batchSize: 2, concurrency: 1 }), {
    store,
    transport: transport(),
    runId: "disk-stop",
    fatalCondition: async () => null,
  });
  assert.equal((await store.getRun("disk-stop"))?.state, "Interrupted");
  assert.equal((await store.getRun("disk-stop"))?.nextOrdinal, 2);
  assert.equal(await store.countCases("disk-stop"), 2);

  let submissions = 0;
  const fatal = await runBenchmark(benchmarkConfig({ profile: "validation", cases: 20, realScans: 0, batchSize: 2, concurrency: 1 }), {
    store,
    transport: transport(() => { submissions += 1; }),
    runId: "oom-stop",
    fatalCondition: async () => "Docker OOMKilled=true",
  });
  assert.equal(fatal.state, "Failed");
  assert.equal(submissions, 2);
  assert.equal((await store.getRun("oom-stop"))?.terminalError, "Docker OOMKilled=true");
});

class SoakClock implements BenchmarkClock {
  public time = 0;
  public now(): number { return this.time; }
  public sleep(_milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<void>((_resolve, reject) => signal?.addEventListener("abort", () => reject(abortError()), { once: true }));
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

test("eight-hour fake-clock soak repeats checkpointed cycles and writes final summary", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const clock = new SoakClock();
  const timedTransport: BenchmarkTransport = {
    ...transport(),
    submit: async () => {
      clock.time += 3_600_000;
      return { status: 400, body: { error: "invalid" } };
    },
  };
  const result = await runBenchmark(benchmarkConfig({
    profile: "soak",
    cases: 2,
    realScans: 0,
    maxDurationMs: 8 * 3_600_000,
    batchSize: 2,
  }), {
    store,
    transport: timedTransport,
    clock,
    runId: "soak",
    fatalCondition: async () => null,
  });
  assert.equal(result.state, "Completed", JSON.stringify(result.summary));
  assert.equal(result.summary?.cycles, 4, JSON.stringify({ summary: result.summary, clockMs: clock.time }));
  assert.equal(result.summary?.durationMs, 8 * 3_600_000);
  assert.equal(result.summary?.requested, 8);
  assert.equal(await store.countCases("soak"), 8);
  assert.equal(await store.client.benchmarkCycle.count({ where: { runId: "soak" } }), 4);
  assert.equal(new Set((await store.client.benchmarkCase.findMany({ select: { caseId: true } })).map((row) => row.caseId)).size, 8);
  assert.equal((await store.getRun("soak"))?.nextOrdinal, 8);
});

test("short real-clock soak stops at its duration with checkpointed cycles", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const result = await runBenchmark(benchmarkConfig({
    profile: "soak",
    cases: 5,
    realScans: 0,
    maxDurationMs: 250,
    batchSize: 5,
    concurrency: 1,
  }), {
    store,
    transport: transport(),
    runId: "short-soak",
    fatalCondition: async () => null,
  });
  assert.equal(result.state, "Completed", JSON.stringify(result.summary));
  assert.ok(Number(result.summary?.cycles) >= 1);
  assert.equal(await store.countCases("short-soak"), result.summary?.requested);
  assert.equal(await store.client.benchmarkCycle.count({ where: { runId: "short-soak" } }), result.summary?.cycles);
});
