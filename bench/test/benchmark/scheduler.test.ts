import assert from "node:assert/strict";
import test from "node:test";

import { BoundedScheduler, Semaphore, SchedulerStopError, type BenchmarkClock } from "../../src/scheduler.js";

class TestClock implements BenchmarkClock {
  public time = 0;

  public now(): number {
    return this.time;
  }

  public async sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw abortError();
    if (milliseconds === 60_000 || milliseconds === 20) {
      return new Promise<void>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(abortError()), { once: true });
      });
    }
    this.time += milliseconds;
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

test("bounded scheduler limits workers and persists incremental batches", async () => {
  const clock = new TestClock();
  let active = 0;
  let maximumActive = 0;
  const batchSizes: number[] = [];
  const result = await new BoundedScheduler<number, number>({
    total: 50,
    concurrency: 4,
    scanConcurrency: 2,
    requestsPerSecond: null,
    maxDurationMs: 60_000,
    batchSize: 7,
    clock,
    caseAt: (ordinal) => ordinal,
    execute: async (ordinal) => {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      await clock.sleep(1);
      active -= 1;
      return ordinal;
    },
    writeBatch: async (results) => { batchSizes.push(results.length); },
  }).run();
  assert.equal(result.processed, 50);
  assert.equal(result.nextOrdinal, 50);
  assert.equal(result.stopReason, null);
  assert.equal(maximumActive, 4);
  assert.equal(batchSizes.reduce((sum, size) => sum + size, 0), 50);
  assert.ok(batchSizes.every((size) => size <= 7));
});

test("bounded scheduler applies optional rate and separate scan polling bound", async () => {
  const clock = new TestClock();
  const semaphore = new Semaphore(2);
  let active = 0;
  let maximumActive = 0;
  await Promise.all(Array.from({ length: 10 }, () => semaphore.use(async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await clock.sleep(1);
    active -= 1;
  })));
  assert.equal(maximumActive, 2);
  assert.equal(semaphore.activeCount, 0);

  const rateClock = new TestClock();
  const result = await new BoundedScheduler<number, number>({
    total: 4,
    concurrency: 1,
    scanConcurrency: 1,
    requestsPerSecond: 2,
    maxDurationMs: 60_000,
    batchSize: 4,
    clock: rateClock,
    caseAt: (ordinal) => ordinal,
    execute: async (ordinal) => ordinal,
    writeBatch: async () => undefined,
  }).run();
  assert.equal(result.processed, 4);
  assert.equal(rateClock.now(), 1_500);
});

test("bounded scheduler stops new work on signal and storage budget", async () => {
  const signalController = new AbortController();
  const executed: number[] = [];
  const stopped = await new BoundedScheduler<number, number>({
    total: 100,
    concurrency: 1,
    scanConcurrency: 1,
    requestsPerSecond: null,
    maxDurationMs: 60_000,
    batchSize: 1,
    clock: new TestClock(),
    signal: signalController.signal,
    caseAt: (ordinal) => ordinal,
    execute: async (ordinal) => {
      executed.push(ordinal);
      if (ordinal === 2) signalController.abort();
      return ordinal;
    },
    writeBatch: async () => undefined,
  }).run();
  assert.equal(stopped.stopReason, "signal");
  assert.deepEqual(executed, [0, 1, 2]);

  let batches = 0;
  const storage = await new BoundedScheduler<number, number>({
    total: 100,
    concurrency: 1,
    scanConcurrency: 1,
    requestsPerSecond: null,
    maxDurationMs: 60_000,
    batchSize: 2,
    clock: new TestClock(),
    caseAt: (ordinal) => ordinal,
    execute: async (ordinal) => ordinal,
    writeBatch: async () => {
      batches += 1;
      if (batches === 2) throw new SchedulerStopError("storage-limit");
    },
  }).run();
  assert.equal(storage.stopReason, "storage-limit");
  assert.equal(storage.nextOrdinal, 4);
  assert.equal(batches, 2);
});

test("bounded scheduler enforces run duration", async () => {
  const clock = new TestClock();
  const result = await new BoundedScheduler<number, number>({
    total: 5,
    concurrency: 1,
    scanConcurrency: 1,
    requestsPerSecond: null,
    maxDurationMs: 20,
    batchSize: 5,
    clock,
    caseAt: (ordinal) => ordinal,
    execute: async (ordinal) => {
      clock.time = 20;
      return ordinal;
    },
    writeBatch: async () => undefined,
  }).run();
  assert.equal(result.stopReason, "duration");
  assert.equal(result.nextOrdinal, 1);
});

test("durable checkpoints do not advance past an in-flight ordinal", async () => {
  let releaseSecond: () => void = () => undefined;
  const secondMayFail = new Promise<void>((resolve) => { releaseSecond = resolve; });
  const writes: Array<{ results: readonly number[]; nextOrdinal: number }> = [];
  const result = await new BoundedScheduler<number, number>({
    total: 2,
    concurrency: 2,
    scanConcurrency: 1,
    requestsPerSecond: null,
    maxDurationMs: 60_000,
    batchSize: 1,
    clock: new TestClock(),
    caseAt: (ordinal) => ordinal,
    execute: async (ordinal) => {
      if (ordinal === 1) {
        await secondMayFail;
        throw new Error("in-flight case failed");
      }
      return ordinal;
    },
    writeBatch: async (results, nextOrdinal) => {
      writes.push({ results: [...results], nextOrdinal });
      releaseSecond();
    },
  }).run();

  assert.deepEqual(writes, [{ results: [0], nextOrdinal: 1 }]);
  assert.equal(result.stopReason, "harness-error");
  assert.match(result.error?.message ?? "", /in-flight case failed/);
});

test("already persisted ordinals advance the final checkpoint without new cases", async () => {
  const writes: Array<{ results: readonly number[]; nextOrdinal: number }> = [];
  const result = await new BoundedScheduler<number, number>({
    total: 3,
    concurrency: 2,
    scanConcurrency: 1,
    requestsPerSecond: null,
    maxDurationMs: 60_000,
    batchSize: 2,
    clock: new TestClock(),
    caseAt: () => undefined,
    execute: async (ordinal) => ordinal,
    writeBatch: async (results, nextOrdinal) => { writes.push({ results: [...results], nextOrdinal }); },
  }).run();

  assert.equal(result.stopReason, null);
  assert.equal(result.processed, 0);
  assert.deepEqual(writes, [{ results: [], nextOrdinal: 3 }]);
});
