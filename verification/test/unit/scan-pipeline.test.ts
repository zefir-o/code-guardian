import assert from "node:assert/strict";
import test from "node:test";

import { GitRepositoryCloner, CLONE_MAX_BYTES, CLONE_TIMEOUT_MS } from "../../../app/dist/infrastructure/git/git-repository-cloner.js";
import { runCommand, type CommandRunner } from "../../../app/dist/infrastructure/process/run-command.js";
import { LocalTrivyScanner, TRIVY_TIMEOUT_MS } from "../../../app/dist/infrastructure/scanner/local-trivy-scanner.js";
import { VulnerabilityByteLimitError } from "../../../app/dist/infrastructure/report/vulnerability-byte-limiter.js";
import { ScanFailureError } from "../../../app/dist/service/errors.js";
import type { JobStatusUpdate } from "../../../app/dist/service/ports/job-store.js";
import type { Logger, LogFields } from "../../../app/dist/service/ports/logger.js";
import type { RepositoryCloner } from "../../../app/dist/service/ports/repository-cloner.js";
import type { Scanner } from "../../../app/dist/service/ports/scanner.js";
import type { ScanWorkspace, WorkspaceManager } from "../../../app/dist/service/ports/workspace-manager.js";
import type { ReportProcessingService } from "../../../app/dist/service/report-processing.js";
import type { ScanLifecycle } from "../../../app/dist/service/scan-lifecycle.js";
import { ScanPipeline } from "../../../app/dist/worker/scan-pipeline.js";
import { createJob, silentLogger } from "../helpers/factories.js";
import { FakeChild } from "../helpers/fake-child.js";

const workspace: ScanWorkspace = { root: "root", cloneDir: "clone", reportPath: "report.json" };
const job = createJob({ id: "scan-1", status: "Scanning" });

async function waitForChild(child: FakeChild): Promise<void> {
  for (let attempt = 0; attempt < 20 && child.listenerCount("close") === 0; attempt += 1) {
    await Promise.resolve();
  }
  assert.equal(child.listenerCount("close"), 1);
}

interface HarnessOverrides {
  prepare?: WorkspaceManager["prepare"];
  cleanup?: WorkspaceManager["cleanup"];
  clone?: RepositoryCloner["clone"];
  scan?: Scanner["scan"];
  process?: ReportProcessingService["process"];
  transitionStatus?: ScanLifecycle["transitionStatus"];
  cloner?: RepositoryCloner;
  scanner?: Scanner;
  logger?: Logger;
}

function pipelineHarness(overrides: HarnessOverrides = {}) {
  const events: string[] = [];
  const transitions: Array<{ id: string; update: JobStatusUpdate }> = [];
  const errorLogs: Array<{ message: string; fields?: LogFields }> = [];
  let cleanups = 0;
  const lifecycle = {
    async transitionStatus(id: string, update: JobStatusUpdate): Promise<void> {
      events.push(`transition:${update.status}`);
      transitions.push({ id, update });
      await overrides.transitionStatus?.(id, update);
    },
  } as unknown as ScanLifecycle;
  const workspaces: WorkspaceManager = {
    async prepare(scanId) {
      events.push("prepare");
      if (overrides.prepare) return overrides.prepare(scanId);
      return workspace;
    },
    async cleanup(value) {
      events.push("cleanup");
      cleanups += 1;
      if (overrides.cleanup) return overrides.cleanup(value);
    },
  };
  const cloner: RepositoryCloner = overrides.cloner ?? {
    async clone(input) {
      events.push("clone");
      await overrides.clone?.(input);
    },
  };
  const scanner: Scanner = overrides.scanner ?? {
    async scan(input) {
      events.push("scan");
      await overrides.scan?.(input);
    },
  };
  const reports = {
    async process(scanId: string, reportPath: string, signal?: AbortSignal): Promise<number> {
      events.push("report");
      return overrides.process ? overrides.process(scanId, reportPath, signal) : 0;
    },
  } as unknown as ReportProcessingService;
  const logger: Logger = overrides.logger ?? {
    ...silentLogger,
    error(message, fields) {
      errorLogs.push({ message, fields });
    },
  };
  const pipeline = new ScanPipeline(lifecycle, scanner, workspaces, cloner, reports, logger);
  return { pipeline, events, transitions, errorLogs, cleanupCount: () => cleanups };
}

test("runs every stage in order, finalizes, and cleans up once", async () => {
  const harness = pipelineHarness();
  await harness.pipeline.run(job);
  assert.deepEqual(harness.events, ["prepare", "clone", "scan", "report", "cleanup", "transition:Finished"]);
  assert.equal(harness.cleanupCount(), 1);
});

test("passes the worker cancellation signal through report processing", async () => {
  const controller = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  const harness = pipelineHarness({
    async process(_scanId, _reportPath, signal) {
      receivedSignal = signal;
      return 0;
    },
  });

  await harness.pipeline.run(job, controller.signal);

  assert.equal(receivedSignal, controller.signal);
  assert.deepEqual(harness.transitions.map(({ update }) => update.status), ["Finished"]);
});

test("an already-aborted pipeline fails without preparing a workspace", async () => {
  const controller = new AbortController();
  controller.abort();
  const harness = pipelineHarness();

  await harness.pipeline.run(job, controller.signal);

  assert.deepEqual(harness.events, ["transition:Failed"]);
  const update = harness.transitions[0]?.update;
  assert.ok(update?.status === "Failed");
  assert.equal(update.failure.code, "SCAN_ABORTED");
});

test("does not persist Failed when logging throws after a successful Finished transition", async () => {
  const logger: Logger = {
    ...silentLogger,
    info(message) {
      if (message === "scan finished") throw new Error("logging unavailable");
    },
  };
  const harness = pipelineHarness({ logger });

  await assert.rejects(harness.pipeline.run(job), { message: "logging unavailable" });
  assert.deepEqual(harness.events, ["prepare", "clone", "scan", "report", "cleanup", "transition:Finished"]);
  assert.deepEqual(harness.transitions.map(({ update }) => update.status), ["Finished"]);
});

test("maps preparation, clone, scan, report, and finalization failures", async () => {
  const cases: Array<{
    stage: string;
    overrides: HarnessOverrides;
    code: string;
    cleanups: number;
  }> = [
    {
      stage: "preparation",
      overrides: { async prepare() { throw new Error("disk full"); } },
      code: "WORKSPACE_PREPARATION_FAILED",
      cleanups: 0,
    },
    {
      stage: "clone",
      overrides: { async clone() { throw new Error("clone failed"); } },
      code: "CLONE_FAILED",
      cleanups: 1,
    },
    {
      stage: "scan",
      overrides: { async scan() { throw new Error("scan failed"); } },
      code: "SCAN_FAILED",
      cleanups: 1,
    },
    {
      stage: "report",
      overrides: { async process() { throw new Error("parse failed"); } },
      code: "REPORT_PROCESSING_FAILED",
      cleanups: 1,
    },
    {
      stage: "finalization",
      overrides: { async transitionStatus(_id, update) {
        if (update.status === "Finished") throw new Error("database full");
      } },
      code: "SCAN_FAILED",
      cleanups: 1,
    },
  ];

  for (const scenario of cases) {
    const harness = pipelineHarness(scenario.overrides);
    await harness.pipeline.run(job);
    const failure = harness.transitions.at(-1)?.update;
    assert.ok(failure?.status === "Failed", scenario.stage);
    assert.equal(failure.failure.code, scenario.code, scenario.stage);
    assert.equal(harness.cleanupCount(), scenario.cleanups, scenario.stage);
  }
});

test("marks an oversized vulnerability report Failed with the byte-limit error", async () => {
  const harness = pipelineHarness({
    async process() {
      throw new VulnerabilityByteLimitError("Results.0.Vulnerabilities.0", 1_024);
    },
  });
  await harness.pipeline.run(job);
  const update = harness.transitions[0]?.update;
  assert.ok(update?.status === "Failed");
  assert.equal(update.failure.code, "REPORT_PROCESSING_FAILED");
  assert.equal(
    update.failure.message,
    "vulnerability at Results.0.Vulnerabilities.0 exceeds the raw byte limit of 1024 bytes",
  );
  assert.equal(harness.cleanupCount(), 1);
});

test("classifies direct and wrapped ENOSPC errors as DISK_FULL", async () => {
  const direct = Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  const wrapped = new ScanFailureError(
    { code: "CLONE_FAILED", message: "repository clone failed: no space left on device" },
    { cause: new Error("failed to start git", { cause: direct }) },
  );

  for (const error of [direct, wrapped]) {
    const harness = pipelineHarness({ async clone() { throw error; } });
    await harness.pipeline.run(job);
    const update = harness.transitions[0]?.update;
    assert.ok(update?.status === "Failed");
    assert.equal(update.failure.code, "DISK_FULL");
    assert.equal(update.failure.message, error.message);
    assert.equal(harness.cleanupCount(), 1);
  }
});

test("classifies SQLite full errors as DISK_FULL", async () => {
  const sqliteFull = Object.assign(new Error("database or disk is full"), {
    code: "ERR_SQLITE_ERROR",
    errcode: 13,
    errstr: "database or disk is full",
  });
  const scenarios: HarnessOverrides[] = [
    { async process() { throw sqliteFull; } },
    { async transitionStatus(_id, update) {
      if (update.status === "Finished") throw sqliteFull;
    } },
  ];

  for (const overrides of scenarios) {
    const harness = pipelineHarness(overrides);
    await harness.pipeline.run(job);
    const update = harness.transitions.at(-1)?.update;
    assert.ok(update?.status === "Failed");
    assert.equal(update.failure.code, "DISK_FULL");
    assert.equal(update.failure.message, sqliteFull.message);
    assert.equal(harness.cleanupCount(), 1);
  }
});

test("stops classifying cyclic error causes", async () => {
  const error: { cause?: unknown } = {};
  error.cause = error;
  const harness = pipelineHarness({ async clone() { throw error; } });
  await harness.pipeline.run(job);
  const update = harness.transitions[0]?.update;
  assert.ok(update?.status === "Failed");
  assert.equal(update.failure.code, "CLONE_FAILED");
});

test("preserves adapter failure codes and truncates long messages", async () => {
  const timeout = pipelineHarness({
    async clone() {
      throw new ScanFailureError({ code: "CLONE_TIMEOUT", message: "deadline" });
    },
  });
  await timeout.pipeline.run(job);
  const timeoutUpdate = timeout.transitions[0]?.update;
  assert.ok(timeoutUpdate?.status === "Failed");
  assert.equal(timeoutUpdate.failure.code, "CLONE_TIMEOUT");

  const long = pipelineHarness({
    async clone() { throw new Error("x".repeat(5_000)); },
  });
  await long.pipeline.run(job);
  const longUpdate = long.transitions[0]?.update;
  assert.ok(longUpdate?.status === "Failed");
  assert.equal(longUpdate.failure.message.length, 4_000);
});

test("maps non-adapter failures to SCAN_ABORTED when aborted", async () => {
  const controller = new AbortController();
  controller.abort();
  const harness = pipelineHarness({ async clone() { throw new Error("terminated"); } });
  await harness.pipeline.run(job, controller.signal);
  const update = harness.transitions[0]?.update;
  assert.ok(update?.status === "Failed");
  assert.equal(update.failure.code, "SCAN_ABORTED");
});

test("turns cleanup failure after otherwise successful stages into Failed without publishing Finished", async () => {
  const harness = pipelineHarness({ async cleanup() { throw new Error("permission denied"); } });
  await harness.pipeline.run(job);
  assert.deepEqual(harness.events, ["prepare", "clone", "scan", "report", "cleanup", "transition:Failed"]);
  assert.deepEqual(harness.transitions.map(({ update }) => update.status), ["Failed"]);
  const failure = harness.transitions[0]?.update;
  assert.ok(failure?.status === "Failed");
  assert.equal(failure.failure.code, "WORKSPACE_CLEANUP_FAILED");
  assert.equal(failure.failure.message, "workspace cleanup failed: permission denied");
  assert.equal(harness.cleanupCount(), 1);
});

test("contains primary Failed transition rejection, logs it, and cleans up once", async () => {
  const harness = pipelineHarness({
    async scan() { throw new Error("scanner failed"); },
    async transitionStatus(_id, update) {
      if (update.status === "Failed") throw new Error("persistence unavailable");
    },
  });
  await assert.doesNotReject(harness.pipeline.run(job));
  assert.deepEqual(harness.transitions.map(({ update }) => update.status), ["Failed"]);
  assert.deepEqual(harness.errorLogs.at(-1), {
    message: "scan failure persistence failed",
    fields: { scanId: job.id, errorCode: "SCAN_FAILED", error: "persistence unavailable" },
  });
  assert.equal(harness.cleanupCount(), 1);
});

test("retries deferred failure persistence until it becomes durable", async () => {
  let attempts = 0;
  const harness = pipelineHarness({
    async scan() { throw new Error("scanner failed"); },
    async transitionStatus(_id, update) {
      if (update.status === "Failed") {
        attempts += 1;
        if (attempts === 1) throw new Error("persistence unavailable");
      }
    },
  });

  await harness.pipeline.run(job);
  assert.equal(attempts, 1);
  await harness.pipeline.retryPendingFailures();
  assert.equal(attempts, 2);
  await harness.pipeline.retryPendingFailures();
  assert.equal(attempts, 2, "a durable failure must leave the retry queue");
  assert.deepEqual(harness.transitions.map(({ update }) => update.status), ["Failed", "Failed"]);
});

test("contains cleanup Failed transition rejection without publishing Finished", async () => {
  const harness = pipelineHarness({
    async cleanup() { throw new Error("permission denied"); },
    async transitionStatus(_id, update) {
      if (update.status === "Failed") throw new Error("persistence unavailable");
    },
  });
  await assert.doesNotReject(harness.pipeline.run(job));
  assert.deepEqual(harness.transitions.map(({ update }) => update.status), ["Failed"]);
  assert.deepEqual(harness.errorLogs.at(-1), {
    message: "scan failure persistence failed",
    fields: { scanId: job.id, errorCode: "WORKSPACE_CLEANUP_FAILED", error: "persistence unavailable" },
  });
  assert.equal(harness.cleanupCount(), 1);
});

test("preserves the original failure when cleanup also fails", async () => {
  const harness = pipelineHarness({
    async scan() { throw new Error("scanner failed"); },
    async cleanup() { throw new Error("cleanup failed"); },
  });
  await harness.pipeline.run(job);
  assert.equal(harness.transitions.length, 1);
  const failure = harness.transitions[0]?.update;
  assert.ok(failure?.status === "Failed");
  assert.equal(failure.failure.code, "SCAN_FAILED");
  assert.equal(harness.cleanupCount(), 1);
});

test("propagates a real clone timeout to terminal state and cleans up once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  const runner: CommandRunner = (options) => runCommand(options, () => child);
  const cloner = new GitRepositoryCloner(silentLogger, CLONE_TIMEOUT_MS, CLONE_MAX_BYTES, runner);
  const harness = pipelineHarness({ cloner });
  const completion = harness.pipeline.run(job);
  await waitForChild(child);

  t.mock.timers.tick(CLONE_TIMEOUT_MS);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(5_000);
  child.close(null, "SIGKILL");
  await completion;

  const failure = harness.transitions[0]?.update;
  assert.ok(failure?.status === "Failed");
  assert.equal(failure.failure.code, "CLONE_TIMEOUT");
  assert.equal(harness.cleanupCount(), 1);
});

test("propagates a real scanner timeout to terminal state and cleans up once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  const runner: CommandRunner = (options) => runCommand(options, () => child);
  const scanner = new LocalTrivyScanner(silentLogger, "trivy", TRIVY_TIMEOUT_MS, runner);
  const harness = pipelineHarness({ scanner });
  const completion = harness.pipeline.run(job);
  await waitForChild(child);
  await Promise.resolve();

  t.mock.timers.tick(TRIVY_TIMEOUT_MS);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(5_000);
  child.close(null, "SIGKILL");
  await completion;

  const failure = harness.transitions[0]?.update;
  assert.ok(failure?.status === "Failed");
  assert.equal(failure.failure.code, "SCAN_TIMEOUT");
  assert.equal(harness.cleanupCount(), 1);
});
