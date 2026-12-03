import assert from "node:assert/strict";
import test from "node:test";

import { RunMetrics } from "../../src/metrics.js";
import { buildRunReport, compareRunReports, executeCompareCommand, executeReportCommand, redactSecrets } from "../../src/report.js";
import { runBenchmark } from "../../src/runner.js";
import type { BenchmarkTransport } from "../../src/transport.js";
import { benchmarkConfig, benchmarkEnvironment, temporaryBenchmarkStore } from "../helpers/benchmark.js";

async function storedRun(store: Awaited<ReturnType<typeof temporaryBenchmarkStore>>, id: string, failed: boolean) {
  await store.createRun(id, benchmarkConfig(), {
    ...benchmarkEnvironment,
    containerId: id,
    details: { apiToken: "fake-secret-token", nested: { password: "fake-password" } },
  });
  const metrics = new RunMetrics();
  metrics.record({
    caseId: `${id}-1`, ordinal: 0, category: "credentials", payloadJson: "{}", expectation: "http-400-no-job", httpStatus: 400, correct: true, latencyMs: 10,
  });
  metrics.record({
    caseId: `${id}-2`, ordinal: 1, category: "github-nonexistent", payloadJson: "{}", expectation: "accepted-clone-failed", httpStatus: 202,
    scanStatus: "Failed", errorCode: "CLONE_FAILED", correct: !failed, failureClass: failed ? "infrastructure-error" : undefined, latencyMs: 20,
    details: { expectedFailure: !failed, jobsCreated: 1 },
  });
  const aggregates = metrics.snapshot(2, 1_000, 4096);
  await store.appendCases(id, [{
    caseId: `${id}-1`, ordinal: 0, category: "credentials", payloadJson: "{}", expectation: "http-400-no-job", httpStatus: 400, correct: true, latencyMs: 10,
  }, {
    caseId: `${id}-2`, ordinal: 1, category: "github-nonexistent", payloadJson: "{}", expectation: "accepted-clone-failed", httpStatus: 202,
    scanStatus: "Failed", errorCode: "CLONE_FAILED", correct: !failed, failureClass: failed ? "infrastructure-error" : undefined, latencyMs: 20,
  }], { nextOrdinal: 2 });
  await store.recordResourceSamples(id, [{
    containerId: id, timestamp: new Date(0), elapsedMs: 0, cgroupCurrentBytes: 100n, cgroupPeakBytes: failed ? 180n : 150n,
    configuredLimit: 200n, effectiveLimit: 200n, accountingStatus: "available",
  }]);
  await store.finishRun(id, failed ? "CompletedWithFailures" : "Completed", { ...aggregates });
}

test("run reports include aggregates, caveats, JSON evidence, and redact secrets read-only", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await storedRun(store, "baseline", false);
  const before = await store.getRun("baseline");
  const report = await buildRunReport(store, "baseline");
  assert.equal(report.id, "baseline");
  assert.equal(report.aggregates?.requested, 2);
  assert.equal(report.outcomeCounts.length, 2);
  assert.deepEqual(report.categoryCounts, { credentials: 1, "github-nonexistent": 1 });
  assert.equal(report.memory.kernelPeakBytes, "150");
  assert.equal(report.memory.sampledMaxima.cgroupCurrentBytes, "100");

  const json = await executeReportCommand({ operation: "report", runId: "baseline", databaseUrl: store.databaseUrl, json: true });
  assert.equal(json.exitCode, 0);
  assert.doesNotMatch(json.output, /fake-secret-token|fake-password/);
  const exported = JSON.parse(json.output) as Record<string, unknown>;
  assert.ok(exported.identity);
  assert.ok(exported.config);
  assert.ok(exported.environment);
  assert.ok(exported.aggregates);
  assert.ok(exported.outcomeCounts);
  assert.match(json.output, /"credentials": 1/);

  const human = await executeReportCommand({ operation: "report", runId: "baseline", databaseUrl: store.databaseUrl, json: false });
  assert.match(human.output, /throughput=/);
  assert.match(human.output, /p95=/);
  assert.match(human.output, /kernelPeak=/);
  assert.match(human.output, /Memory caveat:/);
  assert.deepEqual(await store.getRun("baseline"), before);
});

test("baseline comparisons report units and deltas with optional budget exit status", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await storedRun(store, "baseline", false);
  await storedRun(store, "candidate", true);
  const before = await store.listRuns();
  const baseline = await buildRunReport(store, "baseline");
  const candidate = await buildRunReport(store, "candidate");
  const comparison = compareRunReports(baseline, candidate);
  assert.equal(comparison.correctness.unexpectedFailuresDelta, 1);
  assert.equal(comparison.throughput.unit, "requests/second");
  assert.equal(comparison.latencyMs.exact, false);
  assert.equal(comparison.memoryBytes.kernelPeak.delta, 30);
  assert.equal(comparison.memoryBytes.comparableScope, false);
  assert.equal(comparison.failureRate.delta, 0.5);

  const informational = await executeCompareCommand({
    operation: "compare", baseline: "baseline", candidate: "candidate", databaseUrl: store.databaseUrl, json: true,
    maxLatencyMs: null, maxErrorRate: null, minThroughput: null,
  });
  assert.equal(informational.exitCode, 0);
  assert.match(informational.output, /"declared": false/);
  const budgeted = await executeCompareCommand({
    operation: "compare", baseline: "baseline", candidate: "candidate", databaseUrl: store.databaseUrl, json: false,
    maxLatencyMs: 1, maxErrorRate: 0.1, minThroughput: 10,
  });
  assert.equal(budgeted.exitCode, 1);
  assert.match(budgeted.output, /Budget violation:/);
  assert.deepEqual(await store.listRuns(), before);
});

test("report commands preserve a stored declared-budget failure on later invocations", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const transport: BenchmarkTransport = {
    submit: async () => ({ status: 400, body: { error: "invalid" } }),
    poll: async () => { throw new Error("unexpected poll"); },
    health: async () => ({ status: 200, body: { status: "ok" } }),
  };
  const result = await runBenchmark(benchmarkConfig({ profile: "validation", cases: 1, realScans: 0, minThroughput: 1_000_000 }), {
    store, transport, runId: "budget-failure", fatalCondition: async () => null,
  });
  assert.equal(result.state, "Completed");
  assert.equal(result.exitCode, 1);

  for (const json of [true, false]) {
    const report = await executeReportCommand({ operation: "report", runId: "budget-failure", databaseUrl: store.databaseUrl, json });
    assert.equal(report.exitCode, 1, "a later report must retain the original budget failure");
    if (json) {
      const parsed = JSON.parse(report.output) as { aggregates: { budgets: { declared: boolean; passed: boolean; violations: string[] } } };
      assert.deepEqual(parsed.aggregates.budgets, { declared: true, passed: false, violations: parsed.aggregates.budgets.violations });
    }
  }
});

test("interrupted runs preserve declared-budget failure exit status on later reports", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const controller = new AbortController();
  const transport: BenchmarkTransport = {
    submit: async () => {
      controller.abort();
      return { status: 400, body: { error: "invalid" } };
    },
    poll: async () => { throw new Error("unexpected poll"); },
    health: async () => ({ status: 200, body: { status: "ok" } }),
  };
  const result = await runBenchmark(benchmarkConfig({
    profile: "validation", cases: 2, realScans: 0, concurrency: 1, batchSize: 1, minThroughput: 1_000_000,
  }), {
    store, transport, signal: controller.signal, runId: "interrupted-budget-failure", fatalCondition: async () => null,
  });
  assert.equal(result.state, "Interrupted");
  assert.equal(result.exitCode, 1);

  for (const json of [true, false]) {
    const report = await executeReportCommand({ operation: "report", runId: "interrupted-budget-failure", databaseUrl: store.databaseUrl, json });
    assert.equal(report.exitCode, 1, "a declared budget failure must take precedence over interruption");
  }
});

test("running and early-failed runs render human and JSON reports without fabricated metrics", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("still-running", benchmarkConfig(), benchmarkEnvironment);
  await store.createRun("early-failure", benchmarkConfig(), benchmarkEnvironment);
  await store.finishRun("early-failure", "Failed", { failureClass: "harness-error" }, "bootstrap failed");

  for (const runId of ["still-running", "early-failure"]) {
    assert.equal((await buildRunReport(store, runId)).aggregates, null);
    const human = await executeReportCommand({ operation: "report", runId, databaseUrl: store.databaseUrl, json: false });
    assert.equal(human.exitCode, 1);
    assert.match(human.output, /Metrics: unavailable/);
    assert.doesNotMatch(human.output, /throughput=/);
    const json = await executeReportCommand({ operation: "report", runId, databaseUrl: store.databaseUrl, json: true });
    assert.equal(json.exitCode, 1);
    const parsed = JSON.parse(json.output) as { state: string; aggregates: unknown; terminalError: string | null };
    assert.equal(parsed.state, runId === "still-running" ? "Running" : "Failed");
    assert.equal(parsed.aggregates, null);
    if (runId === "early-failure") assert.equal(parsed.terminalError, "bootstrap failed");
  }
});

test("secret redaction handles nested credentials without hiding category counters", () => {
  const redacted = redactSecrets({
    authorization: "Bearer secret",
    url: "https://user:pass@example.test",
    env: "API_TOKEN=value",
    credentials: 123,
  }) as Record<string, unknown>;
  assert.equal(redacted.authorization, "[redacted]");
  assert.equal(redacted.url, "https://[redacted]@example.test");
  assert.equal(redacted.env, "API_TOKEN=[redacted]");
  assert.equal(redacted.credentials, 123);
});
