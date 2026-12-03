import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

test("WSL wrapper has valid syntax and observes an existing target without application lifecycle commands", async () => {
  const path = "scripts/benchmark/verify-wsl.sh";
  const syntax = spawnSync("bash", ["-n", path], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const script = await readFile(path, "utf8");
  assert.match(script, /app_compose=\(docker compose -f .*docker-compose\.yml/);
  assert.match(script, /benchmark_compose=\(docker compose -f .*docker-compose\.benchmark\.yml/);
  assert.doesNotMatch(script, /"\$\{app_compose\[\]\}"\s+(up|down|kill|restart)/);
  assert.match(script, /an existing application container is required/);
  assert.match(script, /BENCHMARK_RESOURCE_SAMPLER_STDIN=1/);
  assert.match(script, /app sh -c/);
  assert.match(script, /sampler-pid=%s/);
  assert.match(script, /kill -TERM '\$sampler_container_pid'/);
  assert.match(script, /samples\.jsonl/);
  assert.match(script, /benchmark-drain-samples\.ts/);
  assert.match(script, /resume\|report\|compare\|corpus\|help/);
  assert.match(script, /app_database_fingerprint/);
  assert.doesNotMatch(script, /\/app\/data\/benchmark-samples/);
  assert.doesNotMatch(script, /kill app/);
});

test("target failure uses an unreachable target and benchmark Compose has only independent read-only evidence mounts", async () => {
  const script = await readFile("scripts/benchmark/verify-wsl.sh", "utf8");
  assert.match(script, /BENCHMARK_TARGET=http:\/\/127\.0\.0\.1:1/);
  assert.match(script, /cleanup_project/);
  const compose = await readFile(resolve("..", "docker-compose.benchmark.yml"), "utf8");
  assert.doesNotMatch(compose, /app-data|depends_on|\/app\/data/);
  assert.match(compose, /benchmark-data:\/bench\/data/);
  assert.match(compose, /:\/evidence:ro/);
  assert.match(compose, /mem_limit: 536870912/);
  assert.match(compose, /memswap_limit: 536870912/);
});
