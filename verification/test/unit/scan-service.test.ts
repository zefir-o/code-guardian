import assert from "node:assert/strict";
import test from "node:test";

import type { ScanJob } from "../../../app/dist/domain/scan.js";
import { RepositoryUrlPolicy } from "../../../app/dist/domain/repository-url.js";
import { ReadinessService } from "../../../app/dist/service/readiness-service.js";
import { InvalidRepositoryUrlError, ScanSubmissionClosedError } from "../../../app/dist/service/errors.js";
import { ScanService } from "../../../app/dist/service/scan-service.js";
import type { AuditEventInput, AuditTrail } from "../../../app/dist/service/ports/audit-trail.js";
import type { FindingStore } from "../../../app/dist/service/ports/finding-store.js";
import type { JobStore } from "../../../app/dist/service/ports/job-store.js";
import type { ScanUnitOfWork } from "../../../app/dist/service/ports/unit-of-work.js";
import { createFinding, createJob, silentLogger } from "../helpers/factories.js";

async function collect<T>(values: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  for await (const value of values) collected.push(value);
  return collected;
}

function unusedJobStore(overrides: Partial<JobStore> = {}): JobStore {
  const unused = async (): Promise<never> => { throw new Error("unexpected job-store call"); };
  return {
    createJob: unused,
    countQueued: async () => 0,
    getJob: unused,
    findNextQueued: unused,
    listByStatus: unused,
    updateStatus: unused,
    ping: unused,
    ...overrides,
  };
}

function unusedFindingStore(overrides: Partial<FindingStore> = {}): FindingStore {
  const unused = async (): Promise<never> => { throw new Error("unexpected finding-store call"); };
  return { appendBatch: unused, getPage: unused, count: unused, ...overrides };
}

const unusedUnitOfWork: ScanUnitOfWork = {
  async run(): Promise<never> { throw new Error("unexpected transaction"); },
};

test("submits a configured repository in one job/audit transaction", async () => {
  const auditEvents: AuditEventInput[] = [];
  let createInput: unknown;
  let generateCount = 0;
  const audit: AuditTrail = { async record(event) { auditEvents.push(event); } };
  const transactionJobs = unusedJobStore({
    async createJob(input) {
      createInput = input;
      return createJob({ id: input.id, repositoryUrl: input.repositoryUrl });
    },
  });
  const unitOfWork: ScanUnitOfWork = {
    run: (work) => work({ jobs: transactionJobs, audit }),
  };
  const service = new ScanService(
    unusedJobStore(),
    unusedFindingStore(),
    unitOfWork,
    silentLogger,
    () => { generateCount += 1; return "generated-id"; },
    undefined,
    undefined,
    new RepositoryUrlPolicy(["https://git.example.com/team/*"]),
  );

  assert.deepEqual(
    await service.submitScan("https://git.example.com/team/project"),
    { scanId: "generated-id", status: "Queued" },
  );
  assert.equal(generateCount, 1);
  assert.deepEqual(createInput, {
    id: "generated-id",
    repositoryUrl: "https://git.example.com/team/project",
  });
  assert.deepEqual(auditEvents, [{ scanId: "generated-id", status: "Queued" }]);
});

test("rejects invalid repositories without starting a transaction", async () => {
  const service = new ScanService(
    unusedJobStore(), unusedFindingStore(), unusedUnitOfWork, silentLogger, () => "unused",
  );
  await assert.rejects(service.submitScan("http://github.com/OWASP/NodeGoat"), InvalidRepositoryUrlError);
});

test("shutdown rejects new submissions and preserves already queued jobs", async () => {
  const durableJobs: ScanJob[] = [];
  const transactionJobs = unusedJobStore({
    async countQueued() { return durableJobs.length; },
    async createJob(input) {
      const created = createJob({ id: input.id, repositoryUrl: input.repositoryUrl, status: "Queued" });
      durableJobs.push(created);
      return created;
    },
  });
  const unitOfWork: ScanUnitOfWork = {
    run: (work) => work({ jobs: transactionJobs, audit: { async record() {} } }),
  };
  const service = new ScanService(
    unusedJobStore(),
    unusedFindingStore(),
    unitOfWork,
    silentLogger,
    () => "generated-id",
  );
  await service.submitScan("https://github.com/OWASP/NodeGoat");

  service.shutdown();
  service.shutdown();

  await assert.rejects(
    service.submitScan("https://github.com/OWASP/NodeGoat"),
    ScanSubmissionClosedError,
  );
  assert.equal(durableJobs.length, 1);
  assert.equal(durableJobs[0]?.status, "Queued");
});

test("shutdown aborts response finding iteration before another database page", async () => {
  let pageReads = 0;
  const service = new ScanService(
    unusedJobStore({ async getJob() { return createJob({ status: "Finished" }); } }),
    unusedFindingStore({
      async getPage() {
        pageReads += 1;
        return { findings: [createFinding()], nextCursor: "500" };
      },
    }),
    unusedUnitOfWork,
    silentLogger,
    () => "unused",
  );
  const result = await service.getScan("scan-1");
  assert.ok(result?.status === "Finished");
  assert.ok(!Array.isArray(result.criticalVulnerabilities));
  const iterator = result.criticalVulnerabilities[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { done: false, value: createFinding() });

  service.shutdown();

  await assert.rejects(iterator.next(), { name: "AbortError" });
  assert.equal(pageReads, 1);
});

test("shutdown aborts a buffered finding page before yielding its next finding", async () => {
  const first = createFinding({ VulnerabilityID: "CVE-1" });
  const second = createFinding({ VulnerabilityID: "CVE-2" });
  let pageReads = 0;
  const service = new ScanService(
    unusedJobStore({ async getJob() { return createJob({ status: "Finished" }); } }),
    unusedFindingStore({
      async getPage() {
        pageReads += 1;
        return { findings: [first, second] };
      },
    }),
    unusedUnitOfWork,
    silentLogger,
    () => "unused",
  );
  const result = await service.getScan("scan-1");
  assert.ok(result?.status === "Finished");
  assert.ok(!Array.isArray(result.criticalVulnerabilities));
  const iterator = result.criticalVulnerabilities[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { done: false, value: first });

  service.shutdown();

  await assert.rejects(iterator.next(), { name: "AbortError" });
  assert.equal(pageReads, 1);
});

test("returns undefined for an unknown job", async () => {
  const service = new ScanService(
    unusedJobStore({ async getJob() { return undefined; } }),
    unusedFindingStore(), unusedUnitOfWork, silentLogger, () => "unused",
  );
  assert.equal(await service.getScan("missing"), undefined);
});

test("returns exact metadata without reading findings", async () => {
  for (const job of [
    createJob({ status: "Queued" }),
    createJob({ status: "Scanning" }),
    createJob({ status: "Failed", errorCode: "CLONE_FAILED", error: "clone failed" }),
    createJob({ status: "Failed", errorCode: null, error: null }),
  ]) {
    const service = new ScanService(
      unusedJobStore({ async getJob(id) { assert.equal(id, job.id); return job; } }),
      unusedFindingStore(), unusedUnitOfWork, silentLogger, () => "unused",
    );
    const result = await service.getScan(job.id);
    assert.ok(result);
    assert.equal(result.status, job.status);
    assert.equal("criticalVulnerabilities" in result, false);
    assert.deepEqual(result, {
      scanId: job.id,
      status: job.status,
      ...(job.errorCode ? { errorCode: job.errorCode } : {}),
      ...(job.error ? { error: job.error } : {}),
    });
  }
});

test("streams an empty finished page with the production limit", async () => {
  const calls: unknown[] = [];
  const service = new ScanService(
    unusedJobStore({ async getJob() { return createJob({ status: "Finished" }); } }),
    unusedFindingStore({
      async getPage(scanId, cursor, limit) {
        calls.push({ scanId, cursor, limit });
        return { findings: [] };
      },
    }),
    unusedUnitOfWork, silentLogger, () => "unused",
  );
  const result = await service.getScan("scan-1");
  assert.ok(result?.status === "Finished");
  assert.ok(!Array.isArray(result.criticalVulnerabilities));
  assert.equal(calls.length, 0);
  assert.deepEqual(await collect(result.criticalVulnerabilities), []);
  assert.deepEqual(calls, [{ scanId: "scan-1", cursor: undefined, limit: 500 }]);
});

test("advances finished finding cursors until the final page", async () => {
  const first = createFinding({ VulnerabilityID: "CVE-1" });
  const second = createFinding({ VulnerabilityID: "CVE-2" });
  const cursors: Array<string | undefined> = [];
  const service = new ScanService(
    unusedJobStore({ async getJob() { return createJob({ status: "Finished" }); } }),
    unusedFindingStore({
      async getPage(_scanId, cursor, limit) {
        assert.equal(limit, 500);
        cursors.push(cursor);
        if (cursor === undefined) return { findings: [first], nextCursor: "500" };
        if (cursor === "500") return { findings: [second], nextCursor: "1000" };
        assert.equal(cursor, "1000");
        return { findings: [] };
      },
    }),
    unusedUnitOfWork, silentLogger, () => "unused",
  );
  const result = await service.getScan("scan-1");
  assert.ok(result?.status === "Finished");
  assert.ok(!Array.isArray(result.criticalVulnerabilities));
  assert.deepEqual(await collect(result.criticalVulnerabilities), [first, second]);
  assert.deepEqual(cursors, [undefined, "500", "1000"]);
});

test("returns one finished page with explicit and default limits", async () => {
  const finding = createFinding({ VulnerabilityID: "CVE-1" });
  for (const testCase of [
    { options: { cursor: "40", limit: 2 }, expectedLimit: 2 },
    { options: { cursor: "40" }, expectedLimit: 500 },
  ]) {
    const service = new ScanService(
      unusedJobStore({ async getJob() { return createJob({ status: "Finished" }); } }),
      unusedFindingStore({
        async getPage(scanId, cursor, limit) {
          assert.deepEqual({ scanId, cursor, limit }, {
            scanId: "scan-1",
            cursor: "40",
            limit: testCase.expectedLimit,
          });
          return { findings: [finding], nextCursor: "41" };
        },
      }),
      unusedUnitOfWork, silentLogger, () => "unused",
    );

    assert.deepEqual(await service.getScan("scan-1", testCase.options), {
      scanId: "scan-1",
      status: "Finished",
      criticalVulnerabilities: [finding],
      nextCursor: "41",
    });
  }
});

test("readiness requires accepting work and a healthy database", async () => {
  let pings = 0;
  const jobs = unusedJobStore({ async ping() { pings += 1; } });
  assert.equal(await new ReadinessService(jobs, () => false).isReady(), false);
  assert.equal(pings, 0);
  assert.equal(await new ReadinessService(jobs, () => true).isReady(), true);
  assert.equal(pings, 1);
  const unhealthy = unusedJobStore({ async ping() { throw new Error("offline"); } });
  assert.equal(await new ReadinessService(unhealthy, () => true).isReady(), false);
});
