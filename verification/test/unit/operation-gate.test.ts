import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";

import { OperationGate } from "../../../app/dist/service/operation-gate.js";

test("drains 10,000 operations without exceeding the concurrency limit", async () => {
  let active = 0;
  let maximumActive = 0;
  const gate = new OperationGate(8);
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

test("rejects invalid limits", () => {
  for (const limit of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => new OperationGate(limit), /limit must be positive/);
  }
});
