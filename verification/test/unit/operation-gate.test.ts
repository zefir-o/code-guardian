import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";

import { OperationGate } from "../../../app/dist/service/operation-gate.js";
import { OperationOverloadError } from "../../../app/dist/service/errors.js";
import { deferred } from "../helpers/factories.js";

test("drains 10,000 operations without exceeding the concurrency limit", async () => {
  let active = 0;
  let maximumActive = 0;
  const gate = new OperationGate(8, 10_000);
  const results = await Promise.all(Array.from({ length: 10_000 }, (_, index) => gate.run(async () => {
    active += 1;
    maximumActive = Math.max(maximumActive, active);
    await nextTurn();
    active -= 1;
    return index;
  })));

  assert.equal(maximumActive, 8);
  assert.deepEqual(results, Array.from({ length: 10_000 }, (_, index) => index));
});

test("releases capacity after rejection", async () => {
  const gate = new OperationGate(1);
  await assert.rejects(gate.run(async () => { throw new Error("failed"); }), /failed/);
  assert.equal(await gate.run(async () => "completed"), "completed");
});

test("rejects waiting operations beyond the bounded backlog", async () => {
  const gate = new OperationGate(1, 1);
  const release = deferred<void>();
  const active = gate.run(() => release.promise);
  const waiting = gate.run(async () => "completed");

  await assert.rejects(gate.run(async () => "overloaded"), OperationOverloadError);
  release.resolve();
  await active;
  assert.equal(await waiting, "completed");
});

test("removes aborted waiters without consuming capacity", async () => {
  const gate = new OperationGate(1, 1);
  const release = deferred<void>();
  const active = gate.run(() => release.promise);
  const controller = new AbortController();
  const aborted = gate.run(async () => "aborted", controller.signal);
  controller.abort();
  await assert.rejects(aborted, { name: "AbortError" });

  const waiting = gate.run(async () => "completed");
  release.resolve();
  await active;
  assert.equal(await waiting, "completed");
});

test("rejects invalid limits", () => {
  for (const limit of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new OperationGate(limit), /limit must be positive/);
  }
  for (const limit of [-1, 1.5, Number.NaN]) {
    assert.throws(() => new OperationGate(1, limit), /waiting limit must not be negative/);
  }
});
