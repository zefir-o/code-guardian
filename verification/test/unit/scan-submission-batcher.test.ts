import assert from "node:assert/strict";
import { setImmediate as nextTurn } from "node:timers/promises";
import test from "node:test";

import { ScanSubmissionClosedError, ScanSubmissionOverloadError } from "../../../app/dist/service/errors.js";
import type { AuditTrail } from "../../../app/dist/service/ports/audit-trail.js";
import type { JobStore } from "../../../app/dist/service/ports/job-store.js";
import type { ScanUnitOfWork } from "../../../app/dist/service/ports/unit-of-work.js";
import { ScanSubmissionBatcher } from "../../../app/dist/service/scan-submission-batcher.js";
import { createJob, deferred, silentLogger } from "../helpers/factories.js";

function transactionWith(
  createJob: JobStore["createJob"],
  countQueued: JobStore["countQueued"] = async () => 0,
): JobStore {
  const unexpected = async (): Promise<never> => { throw new Error("unexpected job-store call"); };
  return {
    createJob,
    countQueued,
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

test("stop rejects unwritten submissions and prevents all later durable submissions", async () => {
  let transactions = 0;
  const unitOfWork: ScanUnitOfWork = {
    async run() {
      transactions += 1;
      throw new Error("shutdown must prevent the transaction");
    },
  };
  const batcher = new ScanSubmissionBatcher(unitOfWork, () => "unused", silentLogger);
  const pending = batcher.submit("https://github.com/one/repo");
  const rejection = assert.rejects(pending, ScanSubmissionClosedError);

  batcher.stop();
  batcher.stop();

  await rejection;
  await assert.rejects(
    batcher.submit("https://github.com/two/repo"),
    ScanSubmissionClosedError,
  );
  await nextTurn();
  assert.equal(transactions, 0);
});

test("stop prevents a dequeued batch behind an active write from starting later", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  let generated = 0;
  let transactions = 0;
  const unitOfWork: ScanUnitOfWork = {
    async run(work) {
      transactions += 1;
      started.resolve();
      await release.promise;
      return work({
        jobs: transactionWith(async (input) => createJob({ id: input.id, repositoryUrl: input.repositoryUrl })),
        audit: { async record() {} },
      });
    },
  };
  const batcher = new ScanSubmissionBatcher(unitOfWork, () => `scan-${generated++}`, silentLogger);
  const active = batcher.submit("https://github.com/one/repo");
  await started.promise;
  const waiting = batcher.submit("https://github.com/two/repo");
  const waitingRejection = assert.rejects(waiting, ScanSubmissionClosedError);
  await nextTurn();

  batcher.stop();
  let drained = false;
  const draining = batcher.drain().then(() => { drained = true; });
  await nextTurn();
  assert.equal(drained, false);
  release.resolve();

  assert.deepEqual(await active, { scanId: "scan-0", status: "Queued" });
  await waitingRejection;
  await draining;
  assert.equal(drained, true);
  assert.equal(transactions, 1);
  assert.equal(generated, 1);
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

test("accepts exact capacity and rejects excess without scheduling work", async () => {
  let generated = 0;
  let transactions = 0;
  const unitOfWork: ScanUnitOfWork = {
    run(work) {
      transactions += 1;
      return work({
        jobs: transactionWith(async (input) => createJob({ id: input.id, repositoryUrl: input.repositoryUrl })),
        audit: { async record() {} },
      });
    },
  };
  const batcher = new ScanSubmissionBatcher(
    unitOfWork,
    () => `scan-${generated++}`,
    silentLogger,
    100,
    2,
  );

  const first = batcher.submit("https://github.com/one/repo");
  const second = batcher.submit("https://github.com/two/repo");
  await assert.rejects(
    batcher.submit("https://github.com/excess/repo"),
    ScanSubmissionOverloadError,
  );
  assert.equal(transactions, 0);
  assert.equal(generated, 0);

  await Promise.all([first, second]);
  assert.deepEqual(await batcher.submit("https://github.com/three/repo"), {
    scanId: "scan-2",
    status: "Queued",
  });
  assert.equal(transactions, 2);
  assert.equal(generated, 3);
});

test("counts submissions whose batch is currently persisting", async () => {
  const started = deferred<void>();
  const release = deferred<void>();
  let generated = 0;
  let transactions = 0;
  const unitOfWork: ScanUnitOfWork = {
    async run(work) {
      transactions += 1;
      if (transactions === 1) {
        started.resolve();
        await release.promise;
      }
      return work({
        jobs: transactionWith(async (input) => createJob({ id: input.id, repositoryUrl: input.repositoryUrl })),
        audit: { async record() {} },
      });
    },
  };
  const batcher = new ScanSubmissionBatcher(unitOfWork, () => `scan-${generated++}`, silentLogger, 100, 1);
  const first = batcher.submit("https://github.com/one/repo");
  await started.promise;

  await assert.rejects(batcher.submit("https://github.com/excess/repo"), ScanSubmissionOverloadError);
  assert.equal(transactions, 1);
  assert.equal(generated, 0);

  release.resolve();
  await first;
  assert.deepEqual(await batcher.submit("https://github.com/two/repo"), {
    scanId: "scan-1",
    status: "Queued",
  });
});

test("releases capacity after persistence failure", async () => {
  const failure = new Error("database unavailable");
  let transactions = 0;
  const unitOfWork: ScanUnitOfWork = {
    async run(work) {
      transactions += 1;
      if (transactions === 1) throw failure;
      return work({
        jobs: transactionWith(async (input) => createJob({ id: input.id, repositoryUrl: input.repositoryUrl })),
        audit: { async record() {} },
      });
    },
  };
  const batcher = new ScanSubmissionBatcher(unitOfWork, () => "scan-1", silentLogger, 100, 1);
  await assert.rejects(batcher.submit("https://github.com/one/repo"), failure);
  assert.deepEqual(await batcher.submit("https://github.com/two/repo"), {
    scanId: "scan-1",
    status: "Queued",
  });
});

test("enforces the durable queue ceiling inside submission transactions", async () => {
  let queued = 0;
  let generated = 0;
  const unitOfWork: ScanUnitOfWork = {
    async run(work) {
      return work({
        jobs: transactionWith(
          async (input) => {
            queued += 1;
            return createJob({ id: input.id, repositoryUrl: input.repositoryUrl });
          },
          async () => queued,
        ),
        audit: { async record() {} },
      });
    },
  };
  const batcher = new ScanSubmissionBatcher(
    unitOfWork,
    () => `scan-${generated++}`,
    silentLogger,
    100,
    1_024,
    2,
  );

  await Promise.all([
    batcher.submit("https://github.com/one/repo"),
    batcher.submit("https://github.com/two/repo"),
  ]);
  assert.equal(queued, 2);
  await assert.rejects(batcher.submit("https://github.com/excess/repo"), ScanSubmissionOverloadError);
  assert.equal(generated, 2);

  queued -= 1;
  assert.deepEqual(await batcher.submit("https://github.com/three/repo"), {
    scanId: "scan-2",
    status: "Queued",
  });
  assert.equal(queued, 2);
});

test("rejects invalid batch sizes and backlog limits", () => {
  const unused: ScanUnitOfWork = { async run() { throw new Error("unused"); } };
  for (const size of [0, -1, 1.5]) {
    assert.throws(
      () => new ScanSubmissionBatcher(unused, () => "unused", silentLogger, size),
      /batch size must be positive/,
    );
  }
  for (const limit of [0, -1, 1.5]) {
    assert.throws(
      () => new ScanSubmissionBatcher(unused, () => "unused", silentLogger, 100, limit),
      /maximum pending submissions must be positive/,
    );
    assert.throws(
      () => new ScanSubmissionBatcher(unused, () => "unused", silentLogger, 100, 1_024, limit),
      /maximum queued jobs must be positive/,
    );
  }
});
