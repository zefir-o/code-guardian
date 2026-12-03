import assert from "node:assert/strict";
import test from "node:test";

import { RealScanAllowance, skippedCaseResult } from "../../benchmark/allowance.js";
import { corpusCaseAt } from "../../benchmark/corpus.js";
import { benchmarkConfig, benchmarkEnvironment, temporaryBenchmarkStore } from "../helpers/benchmark.js";

test("real-scan allowance is independent and excess accepted cases are durable skips", async (t) => {
  const store = await temporaryBenchmarkStore(t);
  await store.createRun("allowance", benchmarkConfig({ realScans: 1 }), benchmarkEnvironment);
  const allowance = new RealScanAllowance(1);
  let submissions = 0;
  let validationRequests = 0;
  const results = [];

  for (const ordinal of [0, 1, 15]) {
    const testCase = corpusCaseAt({ seed: 1, count: 16, version: "v1", profile: "mixed" }, ordinal);
    const decision = allowance.evaluate(testCase);
    if (decision === "skipped-real-scan-limit") {
      results.push(skippedCaseResult(testCase));
      continue;
    }
    if (testCase.createsJob) submissions += 1;
    else validationRequests += 1;
  }

  assert.equal(submissions, 1);
  assert.equal(validationRequests, 1);
  assert.equal(allowance.grantedCount, 1);
  assert.equal(results.length, 1);
  await store.appendCases("allowance", results, { nextOrdinal: 16 });
  const persisted = await store.client.benchmarkCase.findFirstOrThrow({ where: { skipReason: "skipped-real-scan-limit" } });
  assert.equal(persisted.correct, true);
  assert.equal(persisted.httpStatus, null);
  assert.equal((await store.getRun("allowance"))?.skipped, 1);
});

test("load default has no allowance and non-job cases do not consume mixed allowance", () => {
  const allowance = new RealScanAllowance(0);
  const invalid = corpusCaseAt({ seed: 1, count: 20, version: "v1", profile: "load" }, 1);
  assert.equal(invalid.createsJob, false);
  assert.equal(allowance.evaluate(invalid), "execute");
  assert.equal(allowance.grantedCount, 0);
});
