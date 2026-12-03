import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";

import type { AuditTrail } from "../../src/service/ports/audit-trail.js";
import type { JobStore } from "../../src/service/ports/job-store.js";
import type { ScanUnitOfWork } from "../../src/service/ports/unit-of-work.js";
import { ScanSubmissionBatcher } from "../../src/service/scan-submission-batcher.js";
import { createJob, silentLogger } from "../helpers/factories.js";

function transactionWith(createJob: JobStore["createJob"]): JobStore {
  const unexpected = async (): Promise<never> => { throw new Error("unexpected job-store call"); };
  return {
    createJob,
    getJob: unexpected,
    findNextQueued: unexpected,
    listByStatus: unexpected,
    updateStatus: unexpected,
    ping: unexpected,
  };
}

test("persists 1,001 submissions in bounded serial transactions", async () => {
  let generated = 0;
  let active = 0;
  let maximumActive = 0;
  const batches: number[] = [];
  const unitOfWork: ScanUnitOfWork = {
    async run(work) {
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      let count = 0;
      const jobs = transactionWith(async (input) => {
        count += 1;
        await nextTurn();
        return createJob({ id: input.id, repositoryUrl: input.repositoryUrl });
      });
      const audit: AuditTrail = { async record() {} };
      try {
        const result = await work({ jobs, audit });
        batches.push(count);
        return result;
      } finally {
        active -= 1;
      }
    },
  };
  const batcher = new ScanSubmissionBatcher(unitOfWork, () => `scan-${generated++}`, silentLogger);

  const submissions = await Promise.all(Array.from({ length: 1_001 }, () =>
    batcher.submit("https://github.com/OWASP/NodeGoat"),
  ));

  assert.equal(new Set(submissions.map(({ scanId }) => scanId)).size, 1_001);
  assert.ok(submissions.every(({ status }) => status === "Queued"));
  assert.deepEqual(batches, [...Array(10).fill(100), 1]);
  assert.equal(maximumActive, 1);
});

test("rejects every submission in a failed batch", async () => {
  const failure = new Error("database unavailable");
  const unitOfWork: ScanUnitOfWork = { async run() { throw failure; } };
  const batcher = new ScanSubmissionBatcher(unitOfWork, () => "unused", silentLogger);
  const results = await Promise.allSettled([
    batcher.submit("https://github.com/one/repo"),
    batcher.submit("https://github.com/two/repo"),
  ]);
  assert.ok(results.every((result) => result.status === "rejected" && result.reason === failure));
});

test("rejects invalid batch sizes", () => {
  const unused: ScanUnitOfWork = { async run() { throw new Error("unused"); } };
  for (const size of [0, -1, 1.5]) {
    assert.throws(
      () => new ScanSubmissionBatcher(unused, () => "unused", silentLogger, size),
      /batch size must be positive/,
    );
  }
});
