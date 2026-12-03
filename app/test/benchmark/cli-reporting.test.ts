import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { runBenchmark } from "../../benchmark/runner.js";
import type { BenchmarkTransport } from "../../benchmark/transport.js";
import { benchmarkConfig, temporaryBenchmarkStore } from "../helpers/benchmark.js";

const transport: BenchmarkTransport = {
  submit: async () => ({ status: 400, body: { error: "invalid" } }),
  poll: async () => { throw new Error("unexpected poll"); },
  health: async () => ({ status: 200, body: { status: "ok" } }),
};

function cli(args: readonly string[]) {
  return spawnSync(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), "scripts/benchmark.ts", ...args], {
    cwd: process.cwd(), encoding: "utf8",
  });
}

test("documented report, compare, and JSON export commands work on disposable stored runs", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  for (const runId of ["baseline", "candidate"]) {
    const result = await runBenchmark(benchmarkConfig({ profile: "validation", cases: 2, realScans: 0 }), {
      store, transport, runId, fatalCondition: async () => null,
    });
    assert.equal(result.exitCode, 0, JSON.stringify(result.summary));
  }
  const report = cli(["report", "--run", "candidate", "--db", store.databaseUrl]);
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /Benchmark candidate: Completed/);
  assert.match(report.stdout, /Latency/);
  assert.match(report.stdout, /Memory:/);

  const exported = cli(["report", "--run", "candidate", "--db", store.databaseUrl, "--json"]);
  assert.equal(exported.status, 0, exported.stderr);
  const exportPath = join(dirname(store.databaseUrl.slice("file:".length)), "benchmark-run.json");
  await writeFile(exportPath, exported.stdout);
  const evidence = JSON.parse(await readFile(exportPath, "utf8")) as { id: string; config: unknown; environment: unknown; aggregates: unknown; outcomeCounts: unknown };
  assert.equal(evidence.id, "candidate");
  assert.ok(evidence.config);
  assert.ok(evidence.environment);
  assert.ok(evidence.aggregates);
  assert.ok(Array.isArray(evidence.outcomeCounts));

  const comparison = cli(["compare", "--baseline", "baseline", "--candidate", "candidate", "--db", store.databaseUrl]);
  assert.equal(comparison.status, 0, comparison.stderr);
  assert.match(comparison.stdout, /Baseline baseline -> candidate candidate/);
  assert.match(comparison.stdout, /not declared; comparison is informational/);
});
