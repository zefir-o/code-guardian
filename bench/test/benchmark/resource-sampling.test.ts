import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { appendResourceSample, collectResourceSample, readCgroup, ResourceSampleImporter, type ResourceSampleRecord } from "../../src/resource-sampling.js";
import { benchmarkConfig, benchmarkEnvironment, temporaryBenchmarkStore } from "../helpers/benchmark.js";
import { temporaryDirectory } from "../helpers/temporary-directory.js";

test("cgroup v2/v1 and process fixtures produce timestamped resource samples", async (t) => {
  for (const version of [2, 1] as const) {
    const root = await temporaryDirectory(t, `benchmark-cgroup-v${version}-`);
    const proc = await temporaryDirectory(t, `benchmark-proc-v${version}-`);
    if (version === 2) {
      await writeFile(join(root, "memory.max"), "200000000\n");
      await writeFile(join(root, "memory.current"), "100000000\n");
      await writeFile(join(root, "memory.peak"), "150000000\n");
    } else {
      await writeFile(join(root, "memory.limit_in_bytes"), "200000000\n");
      await writeFile(join(root, "memory.usage_in_bytes"), "100000000\n");
      await writeFile(join(root, "memory.max_usage_in_bytes"), "150000000\n");
    }
    await processFixture(proc, "123", "node", 50);
    await processFixture(proc, "200", "git", 10);
    await processFixture(proc, "201", "trivy", 20);
    const sample = await collectResourceSample({
      procRoot: proc,
      cgroupRoot: root,
      servicePid: 123,
      configuredLimit: 200_000_000,
      containerId: "fixture",
      startedAt: Date.parse("2026-01-01T00:00:00.000Z"),
      now: new Date("2026-01-01T00:00:01.000Z"),
    });
    assert.equal(sample.accountingStatus, "available");
    assert.equal(sample.serviceRssBytes, 50 * 1024);
    assert.equal(sample.gitRssBytes, 10 * 1024);
    assert.equal(sample.trivyRssBytes, 20 * 1024);
    assert.equal(sample.processCount, 3);
    assert.equal(sample.cgroupCurrentBytes, 100_000_000);
    assert.equal(sample.cgroupPeakBytes, 150_000_000);
    assert.equal(sample.effectiveLimit, 200_000_000);
    assert.equal(sample.elapsedMs, 1_000);
    assert.deepEqual(sample.details, { cgroupVersion: version });
  }
});

test("missing accounting is explicitly unavailable", async (t) => {
  const root = await temporaryDirectory(t, "benchmark-cgroup-missing-");
  const sample = await readCgroup(root, 200_000_000);
  assert.equal(sample.accountingStatus, "unavailable");
  assert.equal(sample.cgroupPeakBytes, null);
  assert.match(String(sample.details.reason), /no supported cgroup/);
});

test("standalone compiled sampler emits JSONL to stdout without project runtime files", async (t) => {
  const root = await temporaryDirectory(t, "benchmark-stdout-cgroup-");
  const proc = await temporaryDirectory(t, "benchmark-stdout-proc-");
  const directory = await temporaryDirectory(t, "benchmark-stdout-sampler-");
  await writeFile(join(root, "memory.max"), "200000000\n");
  await writeFile(join(root, "memory.current"), "100000000\n");
  await writeFile(join(root, "memory.peak"), "150000000\n");
  await processFixture(proc, "123", "node", 50);
  const standalone = join(directory, "sampler.mjs");
  await copyFile(join(process.cwd(), "dist/src/resource-sampler.js"), standalone);
  const result = spawnSync(process.execPath, [standalone, "--service-pid", "123", "--once"], {
    cwd: directory,
    env: {
      ...process.env,
      PROC_ROOT: proc,
      CGROUP_ROOT: root,
      BENCHMARK_CONTAINER_ID: "stdout-fixture",
      BENCHMARK_CONFIGURED_MEMORY_BYTES: "200000000",
    },
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0] ?? "") as ResourceSampleRecord;
  assert.equal(record.containerId, "stdout-fixture");
  assert.equal(record.accountingStatus, "available");
  assert.equal(record.cgroupPeakBytes, 150_000_000);
  assert.equal(record.serviceRssBytes, 50 * 1_024);
});

test("JSONL import is incremental, deduplicated, and separates sampled and kernel maxima", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("samples", benchmarkConfig(), benchmarkEnvironment);
  const directory = await temporaryDirectory(t, "benchmark-jsonl-");
  const path = join(directory, "samples.jsonl");
  const first = sample("2026-01-01T00:00:00.000Z", 100_000_000, 150_000_000);
  const second = sample("2026-01-01T00:00:01.000Z", 120_000_000, 160_000_000);
  await appendResourceSample(path, first);
  const secondText = `${JSON.stringify(second)}\n`;
  await appendFile(path, secondText.slice(0, 20));
  const importer = new ResourceSampleImporter(path);
  assert.deepEqual(await importer.importNew(store, "samples"), { imported: 1, accountingStatus: "available" });
  assert.equal(await store.client.benchmarkResourceSample.count(), 1);
  await appendFile(path, secondText.slice(20));
  assert.deepEqual(await importer.importNew(store, "samples"), { imported: 1, accountingStatus: "available" });
  await appendResourceSample(path, first);
  await importer.importNew(store, "samples");
  assert.equal(await store.client.benchmarkResourceSample.count(), 2);
  const evidence = await store.resourceEvidence("samples");
  assert.equal(evidence.sampledMaxima.cgroupCurrentBytes, "120000000");
  assert.equal(evidence.kernelPeakBytes, "160000000");
  assert.equal(evidence.headroomBytes, "40000000");
  assert.equal(evidence.verdict, "available");
  assert.notEqual(evidence.sampledMaxima.cgroupCurrentBytes, evidence.kernelPeakBytes);
});

test("missing sampler and sampler failure make memory evidence inconclusive", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("missing", benchmarkConfig(), benchmarkEnvironment);
  const importer = new ResourceSampleImporter(join(await temporaryDirectory(t, "benchmark-no-sample-"), "missing.jsonl"));
  assert.equal((await importer.importNew(store, "missing")).accountingStatus, "unavailable");
  assert.equal((await store.resourceEvidence("missing")).verdict, "inconclusive");

  await store.createRun("failed", benchmarkConfig(), benchmarkEnvironment);
  await store.recordResourceSamples("failed", [{
    containerId: "container", timestamp: new Date(0), elapsedMs: 0, accountingStatus: "sampler-failed", details: { error: "read failed" },
  }]);
  const evidence = await store.resourceEvidence("failed");
  assert.equal(evidence.verdict, "inconclusive");
  assert.equal(evidence.accountingStatusCounts["sampler-failed"], 1);
});

test("kernel peak above the effective limit fails the memory verdict", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("over-limit", benchmarkConfig(), benchmarkEnvironment);
  await store.recordResourceSamples("over-limit", [{
    containerId: "container", timestamp: new Date(0), elapsedMs: 0, cgroupCurrentBytes: 100n, cgroupPeakBytes: 201n,
    configuredLimit: 200n, effectiveLimit: 200n, accountingStatus: "available",
  }, {
    containerId: "container", timestamp: new Date(1_000), elapsedMs: 1_000, accountingStatus: "unavailable",
  }]);
  const evidence = await store.resourceEvidence("over-limit");
  assert.equal(evidence.verdict, "limit-exceeded");
  assert.equal(evidence.headroomBytes, "-1");
  assert.match(evidence.caveats.join(" "), /exceeds the effective cgroup limit/);
});

test("a later higher limit cannot hide a per-sample memory exceedance", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("changing-limit", benchmarkConfig(), benchmarkEnvironment);
  await store.recordResourceSamples("changing-limit", [{
    containerId: "container", timestamp: new Date(0), elapsedMs: 0,
    cgroupPeakBytes: 201n, effectiveLimit: 200n, accountingStatus: "available",
  }, {
    containerId: "container", timestamp: new Date(1_000), elapsedMs: 1_000,
    cgroupPeakBytes: 250n, effectiveLimit: 1_000n, accountingStatus: "available",
  }]);

  const evidence = await store.resourceEvidence("changing-limit");
  assert.equal(evidence.kernelPeakBytes, "201");
  assert.equal(evidence.effectiveLimitBytes, "200");
  assert.equal(evidence.headroomBytes, "-1");
  assert.equal(evidence.verdict, "limit-exceeded");
});

test("non-violating evidence reports the minimum headroom from one coherent sample", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("minimum-headroom", benchmarkConfig(), benchmarkEnvironment);
  await store.recordResourceSamples("minimum-headroom", [{
    containerId: "container", timestamp: new Date(0), elapsedMs: 0,
    cgroupPeakBytes: 800n, effectiveLimit: 1_000n, accountingStatus: "available",
  }, {
    containerId: "container", timestamp: new Date(1_000), elapsedMs: 1_000,
    cgroupPeakBytes: 180n, effectiveLimit: 200n, accountingStatus: "available",
  }]);

  const evidence = await store.resourceEvidence("minimum-headroom");
  assert.equal(evidence.kernelPeakBytes, "180");
  assert.equal(evidence.effectiveLimitBytes, "200");
  assert.equal(evidence.headroomBytes, "20");
  assert.equal(evidence.verdict, "available");
});

test("import offsets advance only after durable full and partial batches", async (t) => {
  for (const count of [100, 2]) {
    const store = await temporaryBenchmarkStore(t);
    const runId = `retry-${count}`;
    await store.createRun(runId, benchmarkConfig(), benchmarkEnvironment);
    const directory = await temporaryDirectory(t, `benchmark-jsonl-retry-${count}-`);
    const path = join(directory, "samples.jsonl");
    const samples = Array.from({ length: count }, (_, index) => sample(new Date(index * 1_000).toISOString(), 100_000_000, 150_000_000));
    await writeFile(path, samples.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    const persist = store.recordResourceSamples.bind(store);
    let fail = true;
    store.recordResourceSamples = async (id, batch) => {
      if (fail) {
        fail = false;
        throw new Error("injected persistence failure");
      }
      await persist(id, batch);
    };
    const importer = new ResourceSampleImporter(path);

    await assert.rejects(importer.importNew(store, runId), /injected persistence failure/);
    assert.equal(await store.client.benchmarkResourceSample.count({ where: { runId } }), 0);
    assert.deepEqual(await importer.importNew(store, runId), { imported: count, accountingStatus: "available" });
    assert.equal(await store.client.benchmarkResourceSample.count({ where: { runId } }), count);
    assert.deepEqual(await importer.importNew(store, runId), { imported: 0, accountingStatus: "available" });
    assert.equal(await store.client.benchmarkResourceSample.count({ where: { runId } }), count);
  }
});

test("parse failures retry from the last durable sample without loss", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("parse-retry", benchmarkConfig(), benchmarkEnvironment);
  const path = join(await temporaryDirectory(t, "benchmark-jsonl-parse-retry-"), "samples.jsonl");
  const first = sample("2026-01-01T00:00:00.000Z", 100_000_000, 150_000_000);
  const second = sample("2026-01-01T00:00:01.000Z", 120_000_000, 160_000_000);
  await writeFile(path, `${JSON.stringify(first)}\nnot-json\n`);
  const importer = new ResourceSampleImporter(path);

  await assert.rejects(importer.importNew(store, "parse-retry"), /JSON/);
  assert.equal(await store.client.benchmarkResourceSample.count(), 0);
  await writeFile(path, `${JSON.stringify(first)}\n${JSON.stringify(second)}\n`);
  assert.deepEqual(await importer.importNew(store, "parse-retry"), { imported: 2, accountingStatus: "available" });
  assert.equal(await store.client.benchmarkResourceSample.count(), 2);
});

test("sampler shell launcher has valid syntax", () => {
  const result = spawnSync("bash", ["-n", "scripts/benchmark-resource-sampler.sh"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

async function processFixture(root: string, pid: string, command: string, rssKiB: number): Promise<void> {
  const directory = join(root, pid);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "comm"), `${command}\n`);
  await writeFile(join(directory, "status"), `Name:\t${command}\nVmRSS:\t${rssKiB} kB\n`);
}

function sample(timestamp: string, current: number, peak: number): ResourceSampleRecord {
  return {
    containerId: "container",
    timestamp,
    elapsedMs: 1_000,
    serviceRssBytes: 50_000_000,
    gitRssBytes: 1_000_000,
    trivyRssBytes: 2_000_000,
    processCount: 3,
    cgroupCurrentBytes: current,
    cgroupPeakBytes: peak,
    configuredLimit: 200_000_000,
    effectiveLimit: 200_000_000,
    accountingStatus: "available",
    details: { cgroupVersion: 2 },
  };
}
