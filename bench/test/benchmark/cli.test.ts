import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

function benchmarkCli(args: readonly string[]) {
  return spawnSync(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), "scripts/benchmark.ts", ...args], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
}

test("benchmark CLI prints help without touching production or a database", () => {
  const result = benchmarkCli(["help"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /--profile mixed/);
  assert.match(result.stdout, /Load runs create no jobs/);
  assert.match(result.stdout, /bench:resume/);
});

test("benchmark CLI returns a diagnostic exit for invalid commands", () => {
  const result = benchmarkCli(["not-a-command"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown command 'not-a-command'/);
  assert.match(result.stderr, /Usage:/);
});

test("documented corpus command reports all categories and exact total", () => {
  const result = benchmarkCli(["corpus", "--cases", "2000", "--seed", "1", "--corpus-version", "v1"]);
  assert.equal(result.status, 0, result.stderr);
  const summary = JSON.parse(result.stdout) as { count: number; categories: Record<string, number> };
  assert.equal(summary.count, 2_000);
  assert.equal(Object.keys(summary.categories).length, 15);
  assert.equal(Object.values(summary.categories).reduce((sum, count) => sum + count, 0), 2_000);
  assert.ok(Object.values(summary.categories).every((count) => count >= 100));
});
