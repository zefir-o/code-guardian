import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test, { type TestContext } from "node:test";

import { EXPECTED_MEMORY_CRITICAL } from "./report-generator.js";
import { temporaryDirectory } from "../helpers/temporary-directory.js";
import { FINDING_BATCH_BYTES } from "../../../app/dist/service/report-processing.js";

const MAX_HEAP_BYTES = 48 * 1024 * 1024;
const MAX_RSS_BYTES = 192 * 1024 * 1024;

interface MemoryMetrics {
  parsedCount: number;
  storedCount: number;
  maxBatchSize: number;
  maxBatchBytes: number;
  peakHeapUsed: number;
  maxRss: number;
}

interface ProcessOutcome {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function requiredMetric(value: unknown, name: string): number {
  const metric = typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
  assert.equal(typeof metric, "number", `missing memory metric ${name}`);
  assert.equal(Number.isFinite(metric) && metric >= 0, true, `invalid memory metric ${name}: ${metric}`);
  return metric;
}

export function validateMemoryOutcome(outcome: ProcessOutcome): MemoryMetrics {
  const diagnostics = `exit=${outcome.code}, signal=${outcome.signal}, stdout=${outcome.stdout}, stderr=${outcome.stderr}`;
  assert.equal(outcome.code, 0, `memory workload failed: ${diagnostics}`);
  assert.equal(outcome.signal, null, `memory workload was terminated: ${diagnostics}`);
  let body: unknown;
  try {
    body = JSON.parse(outcome.stdout);
  } catch (error) {
    assert.fail(`memory workload returned invalid metrics: ${diagnostics}; ${String(error)}`);
  }
  const metrics: MemoryMetrics = {
    parsedCount: requiredMetric(body, "parsedCount"),
    storedCount: requiredMetric(body, "storedCount"),
    maxBatchSize: requiredMetric(body, "maxBatchSize"),
    maxBatchBytes: requiredMetric(body, "maxBatchBytes"),
    peakHeapUsed: requiredMetric(body, "peakHeapUsed"),
    maxRss: requiredMetric(body, "maxRss"),
  };
  assert.equal(metrics.parsedCount, EXPECTED_MEMORY_CRITICAL, diagnostics);
  assert.equal(metrics.storedCount, EXPECTED_MEMORY_CRITICAL, diagnostics);
  assert.equal(metrics.maxBatchSize > 0 && metrics.maxBatchSize <= 500, true, diagnostics);
  assert.ok(metrics.maxBatchBytes > 0 && metrics.maxBatchBytes <= FINDING_BATCH_BYTES, diagnostics);
  assert.ok(metrics.peakHeapUsed <= MAX_HEAP_BYTES, `sampled heap budget exceeded: ${diagnostics}`);
  assert.ok(metrics.maxRss <= MAX_RSS_BYTES, `RSS budget exceeded: ${diagnostics}`);
  return metrics;
}

async function compileMemoryWorkload(t: TestContext): Promise<string> {
  const verificationRoot = fileURLToPath(new URL("../../", import.meta.url));
  const applicationRoot = fileURLToPath(new URL("../../../app/", import.meta.url));
  const temporaryRoot = join(verificationRoot, "tmp");
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, "memory-regression-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const compiledApplicationRoot = join(directory, "app");
  const compiledVerificationRoot = join(directory, "verification");
  await mkdir(compiledApplicationRoot, { recursive: true });
  await mkdir(compiledVerificationRoot, { recursive: true });
  await writeFile(join(compiledApplicationRoot, "package.json"), '{"type":"module"}\n', "utf8");
  await writeFile(join(compiledVerificationRoot, "package.json"), '{"type":"module"}\n', "utf8");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await symlink(join(applicationRoot, "node_modules"), join(compiledApplicationRoot, "node_modules"), linkType);
  await symlink(join(applicationRoot, "prisma"), join(compiledApplicationRoot, "prisma"), linkType);
  await copyFile(join(applicationRoot, "prisma.config.ts"), join(compiledApplicationRoot, "prisma.config.ts"));

  const compiler = resolve(verificationRoot, "node_modules/typescript/bin/tsc");
  const applicationCompilation = spawnSync(process.execPath, [
    compiler,
    "-p",
    join(applicationRoot, "tsconfig.json"),
    "--outDir",
    join(compiledApplicationRoot, "dist"),
    "--declaration",
    "false",
    "--sourceMap",
    "false",
  ], { cwd: applicationRoot, encoding: "utf8" });
  assert.equal(
    applicationCompilation.status,
    0,
    `${applicationCompilation.stdout}\n${applicationCompilation.stderr}`,
  );

  const configuration = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      rootDir: verificationRoot,
      outDir: compiledVerificationRoot,
      strict: true,
      noUncheckedIndexedAccess: true,
      esModuleInterop: true,
      skipLibCheck: true,
      sourceMap: false,
      types: ["node"],
    },
    include: [
      join(verificationRoot, "test/memory/memory-workload.ts"),
      join(verificationRoot, "test/memory/report-generator.ts"),
      join(verificationRoot, "test/helpers/factories.ts"),
      join(verificationRoot, "src/temporary-sqlite-database.ts"),
    ],
  };
  const configurationPath = join(directory, "tsconfig.json");
  await writeFile(configurationPath, JSON.stringify(configuration), "utf8");
  const workloadCompilation = spawnSync(process.execPath, [
    compiler,
    "-p",
    configurationPath,
  ], { cwd: verificationRoot, encoding: "utf8" });
  assert.equal(workloadCompilation.status, 0, `${workloadCompilation.stdout}\n${workloadCompilation.stderr}`);
  return join(compiledVerificationRoot, "test/memory/memory-workload.js");
}

async function runWorkload(workloadPath: string, reportPath: string): Promise<ProcessOutcome> {
  const child = spawn(process.execPath, [
    "--max-old-space-size=64",
    "--max-semi-space-size=1",
    workloadPath,
    reportPath,
  ], {
    cwd: fileURLToPath(new URL("../../../app/", import.meta.url)),
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-65_536); });
  return new Promise((resolve) => {
    child.once("error", (error) => {
      stderr = `${stderr}\n${error.message}`;
    });
    child.once("close", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test("streams 10,001 findings within the declared memory budgets", { timeout: 120_000 }, async (t) => {
  const directory = await temporaryDirectory(t, "code-guardian-memory-test-");
  const workloadPath = await compileMemoryWorkload(t);
  const outcome = await runWorkload(workloadPath, join(directory, "report.json"));
  const metrics = validateMemoryOutcome(outcome);
  t.diagnostic(`memory regression metrics: ${JSON.stringify(metrics)}`);
  t.diagnostic(`peak sampled heap: ${(metrics.peakHeapUsed / 1024 / 1024).toFixed(2)} MiB; maximum RSS: ${(metrics.maxRss / 1024 / 1024).toFixed(2)} MiB`);
});

test("memory validation rejects every missing or failing outcome", () => {
  const valid: ProcessOutcome = {
    code: 0,
    signal: null,
    stdout: JSON.stringify({
      parsedCount: EXPECTED_MEMORY_CRITICAL,
      storedCount: EXPECTED_MEMORY_CRITICAL,
      maxBatchSize: 500,
      maxBatchBytes: FINDING_BATCH_BYTES,
      peakHeapUsed: MAX_HEAP_BYTES,
      maxRss: MAX_RSS_BYTES,
    }),
    stderr: "",
  };
  assert.equal(validateMemoryOutcome(valid).parsedCount, EXPECTED_MEMORY_CRITICAL);
  const failures: ProcessOutcome[] = [
    { ...valid, code: 1, stderr: "JavaScript heap out of memory" },
    { ...valid, code: null, signal: "SIGKILL" },
    { ...valid, stdout: "not-json" },
    { ...valid, stdout: "{}" },
    { ...valid, stdout: JSON.stringify({ ...JSON.parse(valid.stdout), parsedCount: 0 }) },
    { ...valid, stdout: JSON.stringify({ ...JSON.parse(valid.stdout), storedCount: 0 }) },
    { ...valid, stdout: JSON.stringify({ ...JSON.parse(valid.stdout), maxBatchSize: 501 }) },
    { ...valid, stdout: JSON.stringify({ ...JSON.parse(valid.stdout), maxBatchBytes: FINDING_BATCH_BYTES + 1 }) },
    { ...valid, stdout: JSON.stringify({ ...JSON.parse(valid.stdout), peakHeapUsed: MAX_HEAP_BYTES + 1 }) },
    { ...valid, stdout: JSON.stringify({ ...JSON.parse(valid.stdout), maxRss: MAX_RSS_BYTES + 1 }) },
  ];
  for (const failure of failures) assert.throws(() => validateMemoryOutcome(failure));
});
