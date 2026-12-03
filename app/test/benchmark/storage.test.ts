import assert from "node:assert/strict";
import test from "node:test";

import { runBenchmark } from "../../benchmark/runner.js";
import { BenchmarkStorageError, isBenchmarkStorageError, preflightBenchmarkStorage } from "../../benchmark/storage.js";
import type { BenchmarkTransport } from "../../benchmark/transport.js";
import { benchmarkConfig, temporaryBenchmarkStore } from "../helpers/benchmark.js";

test("benchmark storage preflight accepts sufficient space and rejects a low ceiling before writes", async () => {
  const available = await preflightBenchmarkStorage("file:nonexistent-benchmark.db", 1_000, async () => ({ bavail: 1, bsize: 1_000 }));
  assert.equal(available.availableBytes, 1_000);
  assert.equal(available.requiredBytes, 1_000);
  await assert.rejects(
    preflightBenchmarkStorage("file:nonexistent-benchmark.db", 1_000, async () => ({ bavail: 99, bsize: 1 })),
    (error: unknown) => {
      assert.ok(error instanceof BenchmarkStorageError);
      assert.equal(error.details.availableBytes, 99);
      assert.equal(error.details.requiredBytes, 1_000);
      assert.match(error.message, /Insufficient free disk space/);
      return true;
    },
  );
  assert.equal(isBenchmarkStorageError(new Error("ENOSPC: no space left on device")), true);
  assert.equal(isBenchmarkStorageError(new Error("SQLITE_FULL: database or disk is full")), true);
  assert.equal(isBenchmarkStorageError(new Error("other failure")), false);
});

test("low-space preflight returns storage-limit without creating a run or submitting work", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  let submissions = 0;
  const transport: BenchmarkTransport = {
    submit: async () => { submissions += 1; return { status: 400, body: {} }; },
    poll: async () => { throw new Error("unexpected poll"); },
    health: async () => ({ status: 200, body: {} }),
  };
  const result = await runBenchmark(benchmarkConfig(), {
    store,
    transport,
    storagePreflight: async () => { throw new BenchmarkStorageError({ path: "fixture", availableBytes: 0, requiredBytes: 1, currentDatabaseBytes: 0 }); },
    runId: "low-space",
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.summary?.failureClass, "storage-limit");
  assert.match(String(result.summary?.error), /Insufficient free disk space/);
  assert.equal(submissions, 0);
  assert.equal(await store.client.benchmarkRun.count(), 0);
});
