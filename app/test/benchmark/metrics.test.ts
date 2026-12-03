import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import { evaluateBudgets, LatencyHistogram, RunMetrics } from "../../benchmark/metrics.js";
import type { BenchmarkCaseResult } from "../../benchmark/store.js";

test("latency histogram keeps exact aggregates and documented approximate percentiles", () => {
  const histogram = new LatencyHistogram();
  for (const latency of [0, 1, 2, 3, 10, 100]) histogram.record(latency);
  const snapshot = histogram.snapshot();
  assert.equal(snapshot.count, 6);
  assert.equal(snapshot.minMs, 0);
  assert.equal(snapshot.maxMs, 100);
  assert.equal(snapshot.meanMs, 116 / 6);
  assert.equal(snapshot.p50Ms, 4);
  assert.equal(snapshot.p95Ms, 128);
  assert.equal(snapshot.p99Ms, 128);
  assert.equal(snapshot.exact, false);
  assert.equal(snapshot.buckets.length, 64);
  assert.match(snapshot.method, /approximate/);

  const restored = new LatencyHistogram(snapshot);
  restored.record(1_000);
  assert.equal(restored.snapshot().count, 7);
  assert.equal(restored.snapshot().maxMs, 1_000);
});

test("online run metrics preserve outcome distributions and budgets", () => {
  const metrics = new RunMetrics();
  const base: BenchmarkCaseResult = {
    caseId: "a", ordinal: 0, category: "test", payloadJson: "{}", expectation: "http-400-no-job", correct: true, httpStatus: 400, latencyMs: 10,
  };
  metrics.record(base);
  metrics.record({ ...base, caseId: "b", correct: false, httpStatus: 500, failureClass: "infrastructure-error", latencyMs: 20 });
  metrics.record({ ...base, caseId: "c", scanStatus: "Failed", errorCode: "CLONE_FAILED", details: { expectedFailure: true, jobsCreated: 1 }, latencyMs: 30 });
  metrics.record({ ...base, caseId: "d", skipReason: "skipped-real-scan-limit", httpStatus: undefined, latencyMs: undefined });
  const snapshot = metrics.snapshot(4, 1_000, 4096);
  assert.equal(snapshot.requested, 4);
  assert.equal(snapshot.executed, 3);
  assert.equal(snapshot.skipped, 1);
  assert.equal(snapshot.correct, 3);
  assert.equal(snapshot.unexpectedFailures, 1);
  assert.equal(snapshot.expectedFailures, 1);
  assert.equal(snapshot.jobsCreated, 1);
  assert.deepEqual(snapshot.httpStatus, { "400": 2, "500": 1 });
  assert.deepEqual(snapshot.errorCodes, { CLONE_FAILED: 1 });
  assert.deepEqual(snapshot.failureClasses, { "infrastructure-error": 1 });
  assert.equal(snapshot.throughputPerSecond, 3);
  assert.equal(snapshot.latency.count, 3);
  assert.equal(snapshot.databaseBytes, 4096);

  assert.deepEqual(evaluateBudgets(snapshot, { maxLatencyMs: 1, maxErrorRate: 0.1, minThroughput: 10 }).violations, [
    "p95 latency 32ms exceeds 1ms",
    `error rate ${1 / 3} exceeds 0.1`,
    "throughput 3/s is below 10/s",
  ]);
  assert.equal(evaluateBudgets(snapshot, { maxLatencyMs: null, maxErrorRate: null, minThroughput: null }).declared, false);

  const resumed = new RunMetrics(snapshot);
  resumed.record(base);
  assert.equal(resumed.snapshot(5, 500, 8192).executed, 4);
  assert.equal(resumed.snapshot(5, 500, 8192).durationMs, 1_500);
});

test("large synthetic metric stream remains within a bounded child heap", () => {
  const child = spawnSync(process.execPath, [
    "--max-old-space-size=32",
    resolve("node_modules/tsx/dist/cli.mjs"),
    "test/benchmark/metrics-workload.ts",
  ], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
  const result = JSON.parse(child.stdout) as { count: number; buckets: number; heapUsed: number };
  assert.equal(result.count, 100_000);
  assert.equal(result.buckets, 64);
  assert.ok(result.heapUsed > 0);
});
