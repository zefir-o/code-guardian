import assert from "node:assert/strict";
import test from "node:test";

import type { ScanJob } from "../../../app/dist/domain/scan.js";
import type { LogFields, Logger } from "../../../app/dist/service/ports/logger.js";
import type { ScannerAvailability } from "../../../app/dist/service/ports/scanner.js";
import type { ScanLifecycle } from "../../../app/dist/service/scan-lifecycle.js";
import type { ScanPipeline } from "../../../app/dist/worker/scan-pipeline.js";
import { WorkerPool } from "../../../app/dist/worker/worker-pool.js";
import { createJob, deferred, silentLogger, type Deferred } from "../helpers/factories.js";

async function waitUntil(condition: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (condition()) return;
    await Promise.resolve();
  }
  throw new Error("condition was not reached");
}

class RecordingLogger implements Logger {
  readonly errors: Array<{ message: string; fields?: LogFields }> = [];
  debug(): void {}
  info(): void {}
  warn(): void {}
  error(message: string, fields?: LogFields): void { this.errors.push({ message, fields }); }
}

const available: ScannerAvailability = { async waitUntilAvailable() {} };

test("bounds concurrency, drains queued work, starts idempotently, and stops gracefully", async () => {
  const jobs = ["one", "two", "three"].map((id) => createJob({ id, status: "Queued" }));
  const controls = new Map<string, Deferred<void>>();
  const started: string[] = [];
  let claims = 0;
  const lifecycle = {
    async claimQueuedJob(): Promise<ScanJob | undefined> {
      return jobs[claims++];
    },
  } as unknown as ScanLifecycle;
  const pipeline = {
    async retryPendingFailures(): Promise<void> {},
    async run(job: ScanJob): Promise<void> {
      started.push(job.id);
      const control = deferred<void>();
      controls.set(job.id, control);
      await control.promise;
    },
  } as unknown as ScanPipeline;
  const workers = new WorkerPool(2, lifecycle, pipeline, silentLogger, available);

  workers.start();
  workers.start();
  await waitUntil(() => started.length === 2);
  assert.deepEqual(started, ["one", "two"]);
  assert.equal(workers.activeCount, 2);
  assert.equal(workers.acceptingWork, true);

  controls.get("one")?.resolve();
  await waitUntil(() => started.length === 3);
  assert.equal(workers.activeCount, 2);

  const stopping = workers.stop();
  assert.equal(workers.acceptingWork, false);
  controls.get("two")?.resolve();
  controls.get("three")?.resolve();
  await stopping;
  assert.equal(workers.activeCount, 0);
  assert.equal(claims, 3);
});

test("polls an idle queue after a controlled 250 ms wait", async () => {
  let claims = 0;
  const waits: Array<{ milliseconds: number; control: Deferred<void> }> = [];
  const lifecycle = {
    async claimQueuedJob(): Promise<undefined> { claims += 1; return undefined; },
  } as unknown as ScanLifecycle;
  const pipeline = {
    async retryPendingFailures() {},
    async run() { throw new Error("not used"); },
  } as unknown as ScanPipeline;
  const workers = new WorkerPool(
    1,
    lifecycle,
    pipeline,
    silentLogger,
    available,
    (milliseconds, signal) => {
      const control = deferred<void>();
      waits.push({ milliseconds, control });
      signal?.addEventListener("abort", () => control.reject(new Error("aborted")), { once: true });
      return control.promise;
    },
  );
  workers.start();
  try {
    await waitUntil(() => waits.length === 1);
    assert.equal(waits[0]?.milliseconds, 250);
    assert.equal(claims, 1);
    waits[0]?.control.resolve();
    await waitUntil(() => claims === 2);
  } finally {
    await workers.stop();
  }
});

test("contains pipeline exceptions and restores the active count", async () => {
  let claims = 0;
  const logger = new RecordingLogger();
  const lifecycle = {
    async claimQueuedJob(): Promise<ScanJob | undefined> {
      claims += 1;
      return claims === 1 ? createJob({ id: "failing" }) : undefined;
    },
  } as unknown as ScanLifecycle;
  const pipeline = {
    async retryPendingFailures() {},
    async run(): Promise<void> { throw new Error("pipeline escaped"); },
  } as unknown as ScanPipeline;
  const workers = new WorkerPool(1, lifecycle, pipeline, logger, available);
  workers.start();
  await waitUntil(() => logger.errors.some((entry) => entry.message === "worker could not complete job"));
  assert.equal(workers.activeCount, 0);
  assert.equal(logger.errors[0]?.fields?.scanId, "failing");
  await workers.stop();
});

test("retries pending failures before claiming more work", async () => {
  const events: string[] = [];
  const lifecycle = {
    async claimQueuedJob(): Promise<undefined> {
      events.push("claim");
      return undefined;
    },
  } as unknown as ScanLifecycle;
  const pipeline = {
    async retryPendingFailures(): Promise<void> {
      if (events.length === 0) {
        events.push("retry-failed");
        throw new Error("persistence unavailable");
      }
      events.push("retry-succeeded");
    },
    async run(): Promise<void> { throw new Error("not used"); },
  } as unknown as ScanPipeline;
  const workers = new WorkerPool(
    1,
    lifecycle,
    pipeline,
    silentLogger,
    available,
    async (milliseconds) => { events.push(`wait:${milliseconds}`); },
  );

  workers.start();
  await waitUntil(() => events.includes("claim"));
  await workers.stop();
  assert.deepEqual(events.slice(0, 4), ["retry-failed", "wait:1000", "retry-succeeded", "claim"]);
});

test("does not initiate a queue claim after stop while a pre-claim stage is draining", async () => {
  const retryStarted = deferred<void>();
  const releaseRetry = deferred<void>();
  const queued = [createJob({ id: "durable-queued", status: "Queued" })];
  let claims = 0;
  const lifecycle = {
    async claimQueuedJob(): Promise<ScanJob | undefined> {
      claims += 1;
      return queued.shift();
    },
  } as unknown as ScanLifecycle;
  const pipeline = {
    async retryPendingFailures(): Promise<void> {
      retryStarted.resolve();
      await releaseRetry.promise;
    },
    async run(): Promise<void> { throw new Error("not used"); },
  } as unknown as ScanPipeline;
  const workers = new WorkerPool(1, lifecycle, pipeline, silentLogger, available);
  workers.start();
  await retryStarted.promise;

  const stopping = workers.stop();
  releaseRetry.resolve();
  await stopping;

  assert.equal(claims, 0);
  assert.equal(queued[0]?.status, "Queued");
});

test("aborts a worker waiting for scanner availability during stop", async () => {
  let waits = 0;
  const availability: ScannerAvailability = {
    async waitUntilAvailable(signal) {
      waits += 1;
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    },
  };
  const lifecycle = {} as ScanLifecycle;
  const pipeline = { async retryPendingFailures() {} } as unknown as ScanPipeline;
  const workers = new WorkerPool(1, lifecycle, pipeline, silentLogger, availability);
  workers.start();
  await waitUntil(() => waits === 1);
  await workers.stop();
  assert.equal(workers.acceptingWork, false);
});
