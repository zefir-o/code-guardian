import assert from "node:assert/strict";
import test from "node:test";

import { ScanLifecycle } from "../../../app/dist/service/scan-lifecycle.js";
import type { AuditEventInput, AuditTrail } from "../../../app/dist/service/ports/audit-trail.js";
import type { JobStatusUpdate, JobStore } from "../../../app/dist/service/ports/job-store.js";
import type { ScanTransaction, ScanUnitOfWork } from "../../../app/dist/service/ports/unit-of-work.js";
import { createJob } from "../helpers/factories.js";

interface UpdateCall {
  id: string;
  update: JobStatusUpdate;
  expectedStatus?: string;
}

function lifecycleHarness(overrides: Partial<JobStore> = {}) {
  const updates: UpdateCall[] = [];
  const auditEvents: AuditEventInput[] = [];
  let transactions = 0;
  const jobs: JobStore = {
    async createJob() { throw new Error("not used"); },
    async countQueued() { return 0; },
    async getJob() { return undefined; },
    async findNextQueued() { return undefined; },
    async listByStatus() { return []; },
    async updateStatus(id, update, expectedStatus) {
      updates.push({ id, update, expectedStatus });
      return createJob({ id, status: update.status });
    },
    async ping() { throw new Error("not used"); },
    ...overrides,
  };
  const audit: AuditTrail = { async record(event) { auditEvents.push(event); } };
  const unitOfWork: ScanUnitOfWork = {
    async run<T>(work: (transaction: ScanTransaction) => Promise<T>): Promise<T> {
      transactions += 1;
      return work({ jobs, audit });
    },
  };
  return { lifecycle: new ScanLifecycle(unitOfWork), updates, auditEvents, transactions: () => transactions };
}

test("returns no claim when the queue is empty", async () => {
  const harness = lifecycleHarness();
  assert.equal(await harness.lifecycle.claimQueuedJob(), undefined);
  assert.equal(harness.transactions(), 1);
  assert.deepEqual(harness.updates, []);
  assert.deepEqual(harness.auditEvents, []);
});

test("claims a queued job and records its audit event in the transaction", async () => {
  const queued = createJob({ id: "queued-1" });
  const claimed = createJob({ id: queued.id, status: "Scanning" });
  const harness = lifecycleHarness({
    async findNextQueued() { return queued; },
    async updateStatus(id, update, expectedStatus) {
      harness.updates.push({ id, update, expectedStatus });
      return claimed;
    },
  });
  assert.equal(await harness.lifecycle.claimQueuedJob(), claimed);
  assert.deepEqual(harness.updates, [{ id: "queued-1", update: { status: "Scanning" }, expectedStatus: "Queued" }]);
  assert.deepEqual(harness.auditEvents, [{ scanId: "queued-1", status: "Scanning" }]);
});

test("does not audit a lost queued claim race", async () => {
  const harness = lifecycleHarness({
    async findNextQueued() { return createJob(); },
    async updateStatus() { return undefined; },
  });
  assert.equal(await harness.lifecycle.claimQueuedJob(), undefined);
  assert.deepEqual(harness.auditEvents, []);
});

test("claims by ID only for a queued job", async () => {
  for (const queued of [undefined, createJob({ status: "Scanning" }), createJob({ status: "Finished" })]) {
    const harness = lifecycleHarness({ async getJob() { return queued; } });
    assert.equal(await harness.lifecycle.claimQueuedJobById("scan-1"), undefined);
    assert.deepEqual(harness.updates, []);
    assert.deepEqual(harness.auditEvents, []);
  }

  const harness = lifecycleHarness({
    async getJob(id) { assert.equal(id, "scan-1"); return createJob({ id }); },
  });
  assert.equal((await harness.lifecycle.claimQueuedJobById("scan-1"))?.status, "Scanning");
  assert.deepEqual(harness.updates, [{ id: "scan-1", update: { status: "Scanning" }, expectedStatus: "Queued" }]);
});

test("does not audit a lost claim-by-ID race", async () => {
  const harness = lifecycleHarness({
    async getJob() { return createJob(); },
    async updateStatus() { return undefined; },
  });
  assert.equal(await harness.lifecycle.claimQueuedJobById("scan-1"), undefined);
  assert.deepEqual(harness.auditEvents, []);
});

test("pairs finished and failed transitions with the expected audit fields", async () => {
  const harness = lifecycleHarness();
  await harness.lifecycle.transitionStatus("scan-1", { status: "Finished" });
  await harness.lifecycle.transitionStatus("scan-1", {
    status: "Failed",
    failure: { code: "SCAN_FAILED", message: "scanner failed" },
  });
  assert.deepEqual(harness.auditEvents, [
    { scanId: "scan-1", status: "Finished", error: undefined },
    { scanId: "scan-1", status: "Failed", error: "scanner failed" },
  ]);
  assert.equal(harness.updates[0]?.expectedStatus, undefined);
});

test("rejects a transition for a missing job without auditing it", async () => {
  const harness = lifecycleHarness({ async updateStatus() { return undefined; } });
  await assert.rejects(
    harness.lifecycle.transitionStatus("missing", { status: "Finished" }),
    /scan job not found: missing/,
  );
  assert.deepEqual(harness.auditEvents, []);
});

test("recovers interrupted jobs and skips updates lost to races", async () => {
  const empty = lifecycleHarness();
  assert.equal(await empty.lifecycle.recoverInterruptedJobs(), 0);

  const stale = [createJob({ id: "one", status: "Scanning" }), createJob({ id: "two", status: "Scanning" })];
  const harness = lifecycleHarness({
    async listByStatus(status, limit) {
      assert.equal(status, "Scanning");
      assert.equal(limit, 100);
      return stale;
    },
    async updateStatus(id, update, expectedStatus) {
      harness.updates.push({ id, update, expectedStatus });
      return id === "one" ? createJob({ id, status: "Failed" }) : undefined;
    },
  });
  assert.equal(await harness.lifecycle.recoverInterruptedJobs(), 1);
  assert.deepEqual(harness.updates.map(({ id, expectedStatus }) => ({ id, expectedStatus })), [
    { id: "one", expectedStatus: "Scanning" },
    { id: "two", expectedStatus: "Scanning" },
  ]);
  assert.deepEqual(harness.auditEvents, [{ scanId: "one", status: "Failed", error: "service restarted" }]);
  assert.deepEqual(harness.updates[0]?.update, {
    status: "Failed",
    failure: { code: "SERVICE_RESTARTED", message: "service restarted" },
  });
});

test("recovery reads bounded batches and reports only durable transitions", async () => {
  const scanning = new Map(
    Array.from({ length: 205 }, (_, index) => [`job-${index}`, createJob({ id: `job-${index}`, status: "Scanning" })]),
  );
  const readSizes: number[] = [];
  const harness = lifecycleHarness({
    async listByStatus(status, limit) {
      assert.equal(status, "Scanning");
      assert.equal(limit, 100);
      const batch = [...scanning.values()].slice(0, limit);
      readSizes.push(batch.length);
      return batch;
    },
    async updateStatus(id, update, expectedStatus) {
      assert.equal(expectedStatus, "Scanning");
      const current = scanning.get(id);
      if (!current) return undefined;
      scanning.delete(id);
      return createJob({ id, status: update.status });
    },
  });

  assert.equal(await harness.lifecycle.recoverInterruptedJobs(), 205);
  assert.deepEqual(readSizes, [100, 100, 5]);
  assert.equal(scanning.size, 0);
  assert.equal(harness.auditEvents.length, 205);
});
