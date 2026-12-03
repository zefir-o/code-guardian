import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { TestContext } from "node:test";

import type { BenchmarkRunConfig } from "../../benchmark/config.js";
import { resolveBenchmarkDatabaseUrl } from "../../benchmark/database-url.js";
import { BenchmarkStore, type BenchmarkEnvironment } from "../../benchmark/store.js";

export function benchmarkConfig(overrides: Partial<BenchmarkRunConfig> = {}): BenchmarkRunConfig {
  return {
    profile: "mixed",
    seed: 1,
    corpusVersion: "v1",
    cases: 20,
    realScans: 1,
    concurrency: 2,
    scanConcurrency: 1,
    requestsPerSecond: null,
    requestTimeoutMs: 1_000,
    scanTimeoutMs: 5_000,
    maxDurationMs: 30_000,
    maxDatabaseBytes: 10_485_760,
    batchSize: 10,
    target: "http://127.0.0.1:3000",
    databaseUrl: "file:unused.db",
    sampleFile: null,
    sampleIntervalMs: 1_000,
    maxLatencyMs: null,
    maxErrorRate: null,
    minThroughput: null,
    ...overrides,
  };
}

export const benchmarkEnvironment: BenchmarkEnvironment = {
  codeIdentity: "test-code",
  imageIdentity: "test-image",
  runtimeIdentity: "test-runtime",
  measurementScope: "process-only",
  samplerPresent: false,
};

export async function temporaryBenchmarkStore(t: TestContext): Promise<BenchmarkStore> {
  const directory = await mkdtemp(join(tmpdir(), "code-guardian-benchmark-"));
  let store: BenchmarkStore | undefined;
  t.after(async () => {
    await store?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const databaseFile = join(directory, "benchmark.db");
  const databaseUrl = resolveBenchmarkDatabaseUrl(`file:${databaseFile}`);
  const migration = spawnSync(process.execPath, [
    resolve("node_modules/prisma/build/index.js"),
    "migrate", "deploy", "--schema", "benchmark/prisma/schema.prisma",
  ], {
    cwd: process.cwd(),
    env: { ...process.env, BENCHMARK_DATABASE_URL: databaseUrl },
    encoding: "utf8",
  });
  assert.equal(migration.status, 0, `${migration.stdout}\n${migration.stderr}`);
  store = new BenchmarkStore(databaseUrl);
  return store;
}
