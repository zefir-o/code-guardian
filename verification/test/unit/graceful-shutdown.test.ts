import assert from "node:assert/strict";
import test from "node:test";

import type { ScanJob } from "../../../app/dist/domain/scan.js";
import { ScanSubmissionClosedError } from "../../../app/dist/service/errors.js";
import { GracefulShutdown, type ShutdownResources } from "../../../app/dist/service/graceful-shutdown.js";
import type { JobStore } from "../../../app/dist/service/ports/job-store.js";
import type { ScannerAvailability } from "../../../app/dist/service/ports/scanner.js";
import type { ScanUnitOfWork } from "../../../app/dist/service/ports/unit-of-work.js";
import type { ScanLifecycle } from "../../../app/dist/service/scan-lifecycle.js";
import { ScanService } from "../../../app/dist/service/scan-service.js";
import type { ScanPipeline } from "../../../app/dist/worker/scan-pipeline.js";
import { WorkerPool } from "../../../app/dist/worker/worker-pool.js";
import { createJob, deferred, silentLogger } from "../helpers/factories.js";

function resources(overrides: Partial<ShutdownResources> = {}): ShutdownResources {
  return {
    stopAdmission() {},
    async drainSubmissions() {},
    async stopWorkers() {},
    async closeWebServer() {},
    forceCloseWebServer() {},
    stopServerPool() {},
    async disconnectDatabase() {},
    ...overrides,
  };
}

test("SIGTERM immediately closes admission, drains workers and HTTP together, and preserves queued jobs", async () => {
  const durableJobs: ScanJob[] = [];
  const store: JobStore = {
    async createJob(input) {
      const job = createJob({ id: input.id, repositoryUrl: input.repositoryUrl, status: "Queued" });
      durableJobs.push(job);
      return job;
    },
    async countQueued() { return durableJobs.length; },
    async getJob() { throw new Error("not used"); },
    async findNextQueued() { throw new Error("not used"); },
    async listByStatus() { throw new Error("not used"); },
    async updateStatus() { throw new Error("not used"); },
    async ping() {},
  };
  const unitOfWork: ScanUnitOfWork = {
    run: (work) => work({ jobs: store, audit: { async record() {} } }),
  };
  const service = new ScanService(store, {
    async appendBatch() { throw new Error("not used"); },
    async getPage() { throw new Error("not used"); },
    async count() { throw new Error("not used"); },
  }, unitOfWork, silentLogger, () => "queued-id");
  await service.submitScan("https://github.com/OWASP/NodeGoat");

  let claims = 0;
  const lifecycle = {
    async claimQueuedJob(): Promise<ScanJob | undefined> {
      claims += 1;
      return durableJobs.shift();
    },
  } as unknown as ScanLifecycle;
  const pipeline = { async retryPendingFailures() {} } as unknown as ScanPipeline;
  const availabilityStarted = deferred<void>();
  const availability: ScannerAvailability = {
    async waitUntilAvailable(signal) {
      availabilityStarted.resolve();
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(new Error("availability wait aborted")), { once: true });
      });
    },
  };
  const workers = new WorkerPool(1, lifecycle, pipeline, silentLogger, availability);
  workers.start();
  await availabilityStarted.promise;

  const events: string[] = [];
  let forcedCloses = 0;
  let deadlines = 0;
  const shutdown = new GracefulShutdown(resources({
    stopAdmission() {
      events.push("admission");
      service.shutdown();
    },
    async stopWorkers() {
      events.push("workers");
      await workers.stop();
    },
    async closeWebServer() { events.push("web"); },
    forceCloseWebServer() { forcedCloses += 1; },
    stopServerPool() { events.push("server-pool"); },
    async drainSubmissions() { events.push("submissions"); },
    async disconnectDatabase() { events.push("database"); },
  }), silentLogger, 1_000, () => { deadlines += 1; });

  assert.equal(await shutdown.shutdown("SIGTERM"), true);
  assert.deepEqual(events, ["admission", "workers", "web", "server-pool", "submissions", "database"]);
  await assert.rejects(
    service.submitScan("https://github.com/OWASP/NodeGoat"),
    ScanSubmissionClosedError,
  );
  assert.equal(claims, 0);
  assert.equal(durableJobs.length, 1);
  assert.equal(durableJobs[0]?.status, "Queued");
  assert.equal(workers.acceptingWork, false);
  assert.equal(forcedCloses, 0);
  assert.equal(deadlines, 0);
});

test("a stalled stage force-closes responses, disconnects once, and exits at the final deadline", { timeout: 500 }, async () => {
  const stalled = new Promise<void>(() => undefined);
  let forcedCloses = 0;
  let disconnects = 0;
  let deadlines = 0;
  const shutdown = new GracefulShutdown(resources({
    stopWorkers: () => stalled,
    closeWebServer: () => stalled,
    drainSubmissions: () => stalled,
    forceCloseWebServer() { forcedCloses += 1; },
    async disconnectDatabase() { disconnects += 1; },
  }), silentLogger, 10, () => { deadlines += 1; });

  assert.equal(await shutdown.shutdown("SIGTERM"), false);
  assert.equal(forcedCloses, 1);
  assert.equal(disconnects, 1);
  assert.equal(deadlines, 1);

  assert.equal(await shutdown.shutdown("SIGINT"), false);
  assert.equal(forcedCloses, 1);
  assert.equal(disconnects, 1);
  assert.equal(deadlines, 1);
});

test("observes close rejections and still disconnects after successful drains", async () => {
  let disconnects = 0;
  let deadlines = 0;
  const shutdown = new GracefulShutdown(resources({
    async closeWebServer() { throw new Error("close failed"); },
    async disconnectDatabase() { disconnects += 1; },
  }), silentLogger, 1_000, () => { deadlines += 1; });

  assert.equal(await shutdown.shutdown("SIGTERM"), false);
  assert.equal(disconnects, 1);
  assert.equal(deadlines, 0);
});
