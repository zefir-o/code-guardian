import assert from "node:assert/strict";
import test from "node:test";

import { BenchmarkStore, type BenchmarkCaseResult } from "../../src/store.js";
import { benchmarkConfig, benchmarkEnvironment, temporaryBenchmarkStore } from "../helpers/benchmark.js";

function caseResult(ordinal: number, overrides: Partial<BenchmarkCaseResult> = {}): BenchmarkCaseResult {
  return {
    caseId: `v1-1-${ordinal}`,
    ordinal,
    category: "unsupported-host",
    payloadJson: JSON.stringify({ repositoryUrl: "https://example.test/repo" }),
    expectation: "http-400-no-job",
    httpStatus: 400,
    correct: true,
    ...overrides,
  };
}

test("benchmark store persists separate append-only runs and transactional checkpoints", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  const config = benchmarkConfig({ databaseUrl: store.databaseUrl });
  await store.createRun("run-a", config, benchmarkEnvironment);
  await store.appendCases("run-a", [
    caseResult(0),
    caseResult(1, { httpStatus: undefined, skipReason: "skipped-real-scan-limit" }),
  ], { nextOrdinal: 2 });
  await store.createRun("run-b", config, benchmarkEnvironment);
  await store.appendCases("run-b", [caseResult(0)], { nextOrdinal: 1 });

  const first = await store.getRun("run-a");
  assert.equal(first?.executed, 1);
  assert.equal(first?.skipped, 1);
  assert.equal(first?.nextOrdinal, 2);
  assert.equal(first?.state, "Running");
  assert.equal(await store.countCases("run-a"), 2);
  assert.equal(await store.countCases("run-b"), 1);
  assert.deepEqual((await store.listRuns()).map((run) => run.id), ["run-a", "run-b"]);

  await assert.rejects(store.appendCases("run-a", [
    caseResult(2),
    caseResult(0),
  ], { nextOrdinal: 3 }));
  assert.equal(await store.countCases("run-a"), 2, "the first new case must roll back with the duplicate");
  assert.equal((await store.getRun("run-a"))?.nextOrdinal, 2, "checkpoint must roll back with the case batch");
  assert.equal((await store.client.benchmarkCase.findUnique({
    where: { runId_caseId: { runId: "run-a", caseId: "v1-1-2" } },
  })), null);

  await store.finishRun("run-b", "Completed", { throughput: 1 });
  assert.equal((await store.getRun("run-a"))?.state, "Running");
  assert.equal((await store.getRun("run-b"))?.state, "Completed");
  assert.ok(await store.databaseBytes() > 0);
});

test("benchmark resource samples deduplicate and database contains no job tables", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("run-a", benchmarkConfig(), benchmarkEnvironment);
  const sample = {
    containerId: "container-a",
    timestamp: new Date("2026-01-01T00:00:00.000Z"),
    elapsedMs: 1_000,
    serviceRssBytes: 50_000_000n,
    cgroupCurrentBytes: 100_000_000n,
    cgroupPeakBytes: 150_000_000n,
    configuredLimit: 200_000_000n,
    effectiveLimit: 200_000_000n,
    accountingStatus: "available" as const,
  };
  await store.client.$executeRaw`
    INSERT INTO "benchmark_resource_samples"
      (
        "runId", "containerId", "timestamp", "elapsedMs", "serviceRssBytes",
        "cgroupCurrentBytes", "cgroupPeakBytes", "configuredLimit", "effectiveLimit", "accountingStatus"
      )
    VALUES
      (
        ${"run-a"}, ${sample.containerId}, ${sample.timestamp.getTime()}, ${sample.elapsedMs}, ${sample.serviceRssBytes},
        ${sample.cgroupCurrentBytes}, ${sample.cgroupPeakBytes}, ${sample.configuredLimit}, ${sample.effectiveLimit}, ${sample.accountingStatus}
      )
  `;
  await store.recordResourceSamples("run-a", [sample]);
  await store.recordResourceSamples("run-a", [sample]);
  assert.equal(await store.client.benchmarkResourceSample.count(), 1, "Prisma 6 timestamps must retain their upsert identity");
  const timestampStorage = await store.client.$queryRaw<Array<{ storage: string }>>`
    SELECT typeof("timestamp") AS "storage" FROM "benchmark_resource_samples"
  `;
  assert.equal(timestampStorage[0]?.storage, "integer");
  const persisted = await store.client.benchmarkResourceSample.findFirstOrThrow();
  assert.equal(persisted.cgroupPeakBytes, 150_000_000n);

  const tables = await store.client.$queryRaw<Array<{ name: string }>>`SELECT name FROM sqlite_master WHERE type = 'table'`;
  assert.ok(tables.some((table) => table.name === "benchmark_runs"));
  assert.ok(tables.some((table) => table.name === "benchmark_cases"));
  assert.ok(tables.some((table) => table.name === "benchmark_resource_samples"));
  assert.equal(tables.some((table) => table.name === "jobs"), false);
  assert.equal(tables.some((table) => table.name === "vulnerabilities"), false);
});

test("real-scan accounting counts interrupted accepted jobs but not submissions without scan IDs", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("real-scan-accounting", benchmarkConfig(), benchmarkEnvironment);
  await store.appendCases("real-scan-accounting", [
    caseResult(0, { expectation: "accepted-finished", httpStatus: 202, scanId: "accepted-interrupted", correct: false, skipReason: "interrupted-in-flight" }),
    caseResult(1, { expectation: "accepted-finished", httpStatus: 202, correct: false, skipReason: "interrupted-in-flight" }),
    caseResult(2, { expectation: "accepted-clone-failed", httpStatus: 202, scanId: "accepted-terminal", correct: true }),
    caseResult(3, { httpStatus: 400, scanId: "not-a-real-scan" }),
  ], { nextOrdinal: 4 });

  assert.equal(await store.countConsumedRealScans("real-scan-accounting"), 2);
});

test("benchmark store rejects a duplicate run identity", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("same-id", benchmarkConfig(), benchmarkEnvironment);
  await assert.rejects(store.createRun("same-id", benchmarkConfig(), benchmarkEnvironment));
  assert.equal(await store.client.benchmarkRun.count(), 1);
  assert.ok(store instanceof BenchmarkStore);
});

test("resume claims the interrupted state atomically", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("resume-race", benchmarkConfig(), benchmarkEnvironment);
  await store.finishRun("resume-race", "Interrupted", {});

  const claims = await Promise.allSettled([store.markResumed("resume-race"), store.markResumed("resume-race")]);
  assert.equal(claims.filter((claim) => claim.status === "fulfilled").length, 1);
  assert.equal(claims.filter((claim) => claim.status === "rejected").length, 1);
  assert.equal((await store.getRun("resume-race"))?.state, "Running");
  await assert.rejects(store.markResumed("resume-race"), /Only an Interrupted benchmark run/);
});
