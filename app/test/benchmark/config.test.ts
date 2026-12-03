import assert from "node:assert/strict";
import test from "node:test";

import { BenchmarkConfigError, parseBenchmarkArguments, parseByteSize, parseDuration } from "../../benchmark/config.js";

test("benchmark CLI parses each operation and safe run defaults", () => {
  const mixed = parseBenchmarkArguments(["--profile", "mixed", "--cases", "2000", "--real-scans", "4"]);
  assert.equal(mixed.operation, "run");
  if (mixed.operation !== "run") return;
  assert.equal(mixed.config.profile, "mixed");
  assert.equal(mixed.config.cases, 2_000);
  assert.equal(mixed.config.realScans, 4);
  assert.equal(mixed.config.maxDatabaseBytes, 1_073_741_824);

  for (const profile of ["validation", "real-scan", "soak", "load"]) {
    assert.equal(parseBenchmarkArguments(["--profile", profile]).operation, "run");
  }
  assert.deepEqual(parseBenchmarkArguments(["report", "--run", "r1"]), {
    operation: "report", runId: "r1", databaseUrl: "file:../data/code-guardian-benchmark.db", json: false,
  });
  assert.equal(parseBenchmarkArguments(["resume", "--run", "r1"]).operation, "resume");
  assert.equal(parseBenchmarkArguments(["compare", "--baseline", "a", "--candidate", "b"]).operation, "compare");
  assert.equal(parseBenchmarkArguments(["corpus", "--cases", "2500"]).operation, "corpus");
  assert.equal(parseBenchmarkArguments(["help"]).operation, "help");
});

test("benchmark load defaults cannot create jobs", () => {
  const command = parseBenchmarkArguments(["--profile", "load", "--requests", "100000"]);
  assert.equal(command.operation, "run");
  if (command.operation !== "run") return;
  assert.equal(command.config.cases, 100_000);
  assert.equal(command.config.realScans, 0);
  assert.equal(command.config.concurrency, 20);
});

test("benchmark durations, rates, counts, concurrency, and storage are validated", () => {
  assert.equal(parseDuration("250ms"), 250);
  assert.equal(parseDuration("8h"), 28_800_000);
  assert.equal(parseByteSize("1.5MiB"), 1_572_864);
  for (const value of ["0s", "-1s", "1", "Infinitys", "1d"]) {
    assert.throws(() => parseDuration(value), BenchmarkConfigError);
  }
  for (const args of [
    ["--profile", "load", "--requests", "0"],
    ["--profile", "mixed", "--cases", "1.5"],
    ["--profile", "mixed", "--concurrency", "0"],
    ["--profile", "mixed", "--rate", "NaN"],
    ["--profile", "mixed", "--max-db-size", "1GB"],
    ["--profile", "mixed", "--max-error-rate", "1.1"],
    ["--profile", "mixed", "--sample-interval", "50ms"],
  ]) {
    assert.throws(() => parseBenchmarkArguments(args), BenchmarkConfigError);
  }
});

test("benchmark real scans require an independent explicit allowance", () => {
  assert.throws(() => parseBenchmarkArguments(["--profile", "validation", "--real-scans", "1"]), /cannot create/);
  assert.throws(() => parseBenchmarkArguments(["--profile", "real-scan", "--real-scans", "0"]), /greater than zero/);
  assert.throws(() => parseBenchmarkArguments(["--profile", "mixed", "--cases", "2", "--real-scans", "3"]), /between 0 and 2/);
  const load = parseBenchmarkArguments(["--profile", "load", "--requests", "10", "--real-scans", "2"]);
  assert.equal(load.operation, "run");
  if (load.operation === "run") assert.equal(load.config.realScans, 2);
});

test("benchmark target restrictions reject arbitrary and credential-bearing targets", () => {
  for (const target of ["example.test", "file:///tmp/x", "http://user:pass@localhost", "http://localhost/path", "http://example.test"]) {
    assert.throws(() => parseBenchmarkArguments(["--target", target]), BenchmarkConfigError);
  }
  const command = parseBenchmarkArguments(["--target", "https://bench.example:8443"], {
    BENCHMARK_TARGET_ALLOWLIST: "other.example,bench.example:8443",
  });
  assert.equal(command.operation, "run");
});

test("benchmark CLI diagnoses unknown commands and options", () => {
  assert.throws(() => parseBenchmarkArguments(["unknown"]), /Unknown command/);
  assert.throws(() => parseBenchmarkArguments(["--profile", "mixed", "--mystery", "1"]), /Unknown option/);
  assert.throws(() => parseBenchmarkArguments(["--profile", "mixed", "--cases"]), /requires a value/);
  assert.throws(() => parseBenchmarkArguments(["--profile", "validation", "--requests", "2"]), /only valid for the load/);
});
