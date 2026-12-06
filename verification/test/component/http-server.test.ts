import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import pino from "../../../app/node_modules/pino/pino.js";

import { buildHttpServer, HTTP_MAX_BODY_BYTES, HTTP_MAX_CONNECTIONS } from "../../../app/dist/controller/http-server.js";
import { finishedResponse, FINISHED_RESPONSE_BUFFER_BYTES } from "../../../app/dist/controller/scan-controller.js";
import type { FastifyInstance } from "../../../app/node_modules/fastify/fastify.js";
import { GracefulShutdown } from "../../../app/dist/service/graceful-shutdown.js";
import { InvalidRepositoryUrlError, OperationOverloadError, ScanSubmissionOverloadError } from "../../../app/dist/service/errors.js";
import type { FindingStore } from "../../../app/dist/service/ports/finding-store.js";
import type { JobStore } from "../../../app/dist/service/ports/job-store.js";
import type { ScanUnitOfWork } from "../../../app/dist/service/ports/unit-of-work.js";
import type { ReadinessService } from "../../../app/dist/service/readiness-service.js";
import { ScanService } from "../../../app/dist/service/scan-service.js";
import type { ScanPageOptions, ScanResult } from "../../../app/dist/service/scan-service.js";
import { ScanSubmissionBatcher } from "../../../app/dist/service/scan-submission-batcher.js";
import { createFinding, createJob, deferred, silentLogger } from "../helpers/factories.js";

interface HttpOverrides {
  apiToken?: string;
  service?: ScanService;
  submitScan?: ScanService["submitScan"];
  getScan?: ScanService["getScan"];
  isReady?: ReadinessService["isReady"];
}

async function httpServer(t: TestContext, overrides: HttpOverrides = {}): Promise<FastifyInstance> {
  const service = overrides.service ?? {
    async submitScan(repositoryUrl: string) {
      if (overrides.submitScan) return overrides.submitScan(repositoryUrl);
      throw new Error("unexpected submit");
    },
    async getScan(scanId: string, page?: ScanPageOptions): Promise<ScanResult | undefined> {
      if (overrides.getScan) return overrides.getScan(scanId, page);
      throw new Error("unexpected status query");
    },
  } as unknown as ScanService;
  const readiness = {
    async isReady() { return overrides.isReady ? overrides.isReady() : true; },
  } as ReadinessService;
  const app = await buildHttpServer({
    service,
    readiness,
    logger: pino({ level: "silent" }),
    ...(overrides.apiToken ? { apiToken: overrides.apiToken } : {}),
  });
  t.after(async () => { await app.close(); });
  return app;
}

test("validates submission schemas before calling the service", async (t) => {
  let submissions = 0;
  const app = await httpServer(t, { async submitScan() { submissions += 1; return { scanId: "id", status: "Queued" }; } });
  const payloads: Array<Record<string, unknown>> = [
    {},
    { repositoryUrl: "" },
    { repositoryUrl: 42 },
    { repositoryUrl: "x".repeat(2049) },
    { repositoryUrl: "https://github.com/owner/repo", extra: true },
  ];
  for (const payload of payloads) {
    const response = await app.inject({ method: "POST", url: "/api/scan", payload });
    assert.equal(response.statusCode, 400, JSON.stringify(payload));
  }
  const nonObject = await app.inject({
    method: "POST", url: "/api/scan", headers: { "content-type": "application/json" }, body: "null",
  });
  assert.equal(nonObject.statusCode, 400);
  assert.equal(submissions, 0);
});

test("bounds REST and GraphQL request bodies before route validation", async (t) => {
  const app = await httpServer(t);
  const submission = await app.inject({
    method: "POST",
    url: "/api/scan",
    payload: { repositoryUrl: "x".repeat(9 * 1024) },
  });
  assert.equal(submission.statusCode, 413);

  const graphql = await app.inject({
    method: "POST",
    url: "/api/graphql",
    payload: { query: "x".repeat(HTTP_MAX_BODY_BYTES) },
  });
  assert.equal(graphql.statusCode, 413);
});

test("returns exact 202 and domain-driven 400 responses", async (t) => {
  let received = "";
  const app = await httpServer(t, {
    async submitScan(repositoryUrl) {
      received = repositoryUrl;
      if (repositoryUrl.includes("invalid")) throw new InvalidRepositoryUrlError("repositoryUrl must use https");
      return { scanId: "scan-1", status: "Queued" };
    },
  });
  const accepted = await app.inject({
    method: "POST", url: "/api/scan", payload: { repositoryUrl: "https://github.com/owner/repo" },
  });
  assert.equal(accepted.statusCode, 202);
  assert.deepEqual(accepted.json(), { scanId: "scan-1", status: "Queued" });
  assert.equal(received, "https://github.com/owner/repo");

  const rejected = await app.inject({
    method: "POST", url: "/api/scan", payload: { repositoryUrl: "invalid" },
  });
  assert.equal(rejected.statusCode, 400);
  assert.deepEqual(rejected.json(), { error: "repositoryUrl must use https" });
});

test("returns 503 with Retry-After and a stable body when submissions are overloaded", async (t) => {
  const app = await httpServer(t, {
    async submitScan() { throw new ScanSubmissionOverloadError(); },
  });
  const response = await app.inject({
    method: "POST",
    url: "/api/scan",
    payload: { repositoryUrl: "https://github.com/owner/repo" },
  });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers["retry-after"], "1");
  assert.deepEqual(response.json(), { error: "scan submission backlog is full" });
});

test("returns 503 when bounded read admission is overloaded", async (t) => {
  const app = await httpServer(t, {
    async getScan() { throw new OperationOverloadError(); },
  });
  const response = await app.inject({ method: "GET", url: "/api/scan/scan-1" });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers["retry-after"], "1");
  assert.deepEqual(response.json(), { error: "operation backlog is full" });
});

test("releases submission capacity after a disconnected client's persistence settles", async (t) => {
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
        jobs: {
          async createJob(input: Parameters<JobStore["createJob"]>[0]) {
            return createJob({ id: input.id, repositoryUrl: input.repositoryUrl });
          },
          async countQueued() { return 0; },
        } as JobStore,
        audit: { async record() {} },
      });
    },
  };
  const submissions = new ScanSubmissionBatcher(
    unitOfWork,
    () => `scan-${generated++}`,
    silentLogger,
    100,
    1,
  );
  const service = new ScanService(
    {} as JobStore,
    {} as FindingStore,
    unitOfWork,
    silentLogger,
    () => `scan-${generated++}`,
    undefined,
    submissions,
  );
  const app = await httpServer(t, { service });
  const payload = { repositoryUrl: "https://github.com/owner/repo" };

  const disconnected = app.inject({
    method: "POST",
    url: "/api/scan",
    payload,
    simulate: { end: true, split: false, error: false, close: true },
  });
  await started.promise;
  const overloaded = await app.inject({ method: "POST", url: "/api/scan", payload });
  assert.equal(overloaded.statusCode, 503);
  assert.equal(generated, 0);

  release.resolve();
  assert.equal((await disconnected).statusCode, 202);
  const accepted = await app.inject({ method: "POST", url: "/api/scan", payload });
  assert.equal(accepted.statusCode, 202);
  assert.deepEqual(accepted.json(), { scanId: "scan-1", status: "Queued" });
});

test("Fastify rejects new submissions once listener close begins", async (t) => {
  let submissions = 0;
  const app = await httpServer(t, {
    async submitScan() {
      submissions += 1;
      return { scanId: "not-created", status: "Queued" };
    },
  });

  const closing = app.close();
  const response = await app.inject({
    method: "POST",
    url: "/api/scan",
    payload: { repositoryUrl: "https://github.com/owner/repo" },
  });
  await closing;

  assert.equal(response.statusCode, 503);
  assert.equal(submissions, 0);
});

test("shutdown drains an admitted disconnected-client transaction before database disconnect", async (t) => {
  const started = deferred<void>();
  const release = deferred<void>();
  let transactionFinished = false;
  let disconnects = 0;
  const unitOfWork: ScanUnitOfWork = {
    async run(work) {
      started.resolve();
      await release.promise;
      const result = await work({
        jobs: {
          async createJob(input: Parameters<JobStore["createJob"]>[0]) {
            return createJob({ id: input.id, repositoryUrl: input.repositoryUrl });
          },
          async countQueued() { return 0; },
        } as JobStore,
        audit: { async record() {} },
      });
      transactionFinished = true;
      return result;
    },
  };
  const submissions = new ScanSubmissionBatcher(unitOfWork, () => "disconnected-scan", silentLogger);
  const service = new ScanService(
    {} as JobStore,
    {} as FindingStore,
    unitOfWork,
    silentLogger,
    () => "unused",
    undefined,
    submissions,
  );
  const app = await httpServer(t, { service });
  const disconnected = app.inject({
    method: "POST",
    url: "/api/scan",
    payload: { repositoryUrl: "https://github.com/owner/repo" },
    simulate: { end: true, split: false, error: false, close: true },
  });
  await started.promise;

  const shutdown = new GracefulShutdown({
    stopAdmission: () => service.shutdown(),
    drainSubmissions: () => submissions.drain(),
    async stopWorkers() {},
    async closeWebServer() {},
    forceCloseWebServer() { throw new Error("not used"); },
    stopServerPool() {},
    async disconnectDatabase() {
      assert.equal(transactionFinished, true, "the admitted transaction must finish first");
      disconnects += 1;
    },
  }, silentLogger, 1_000, () => assert.fail("unexpected shutdown deadline"));
  const completion = shutdown.shutdown("SIGTERM");
  await new Promise<void>((resolveImmediate) => setImmediate(resolveImmediate));
  assert.equal(disconnects, 0);
  assert.equal(transactionFinished, false);

  release.resolve();

  assert.equal((await disconnected).statusCode, 202);
  assert.equal(await completion, true);
  assert.equal(transactionFinished, true);
  assert.equal(disconnects, 1);
});

test("keeps health public and enforces bearer authentication everywhere else", async (t) => {
  const app = await httpServer(t, { apiToken: "secret" });
  const health = await app.inject({ method: "GET", url: "/health" });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: "ok" });
  for (const authorization of [undefined, "Bearer wrong", "Basic secret"]) {
    const response = await app.inject({
      method: "GET", url: "/ready", ...(authorization ? { headers: { authorization } } : {}),
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: "unauthorized" });
  }
  const ready = await app.inject({
    method: "GET", url: "/ready", headers: { authorization: "Bearer secret" },
  });
  assert.equal(ready.statusCode, 200);
});

test("returns health and readiness probe payloads", async (t) => {
  const healthy = await httpServer(t);
  assert.equal(healthy.server.maxConnections, HTTP_MAX_CONNECTIONS);
  assert.equal(healthy.server.maxRequestsPerSocket, 1);
  assert.deepEqual((await healthy.inject({ method: "GET", url: "/health" })).json(), { status: "ok" });
  assert.deepEqual((await healthy.inject({ method: "GET", url: "/ready" })).json(), { status: "ready" });

  const notReady = await httpServer(t, { async isReady() { return false; } });
  const response = await notReady.inject({ method: "GET", url: "/ready" });
  assert.equal(response.statusCode, 503);
  assert.deepEqual(response.json(), { status: "not ready" });
});

test("returns exact 404 and metadata status payloads", async (t) => {
  const results: Record<string, ScanResult | undefined> = {
    missing: undefined,
    queued: { scanId: "queued", status: "Queued" },
    failed: { scanId: "failed", status: "Failed", errorCode: "SCAN_TIMEOUT", error: "deadline" },
  };
  const app = await httpServer(t, { async getScan(scanId) { return results[scanId]; } });
  for (const [scanId, expected] of Object.entries(results)) {
    const response = await app.inject({ method: "GET", url: `/api/scan/${scanId}` });
    if (expected === undefined) {
      assert.equal(response.statusCode, 404);
      assert.deepEqual(response.json(), { error: "scan not found" });
    } else {
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json(), expected);
    }
  }
  const tooLong = await app.inject({ method: "GET", url: `/api/scan/${"x".repeat(101)}` });
  assert.equal(tooLong.statusCode, 414);
});

test("streams empty and multi-page finished findings as complete JSON", async (t) => {
  const first = createFinding({ VulnerabilityID: "CVE-1" });
  const second = createFinding({ VulnerabilityID: "CVE-2" });
  for (const pages of [[], [[first], [second]]]) {
    const app = await httpServer(t, {
      async getScan() {
        return {
          scanId: "finished",
          status: "Finished",
          criticalVulnerabilities: (async function*() {
            for (const page of pages) yield* page;
          })(),
        };
      },
    });
    const response = await app.inject({ method: "GET", url: "/api/scan/finished" });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"] ?? ""), /application\/json/);
    assert.deepEqual(response.json(), {
      scanId: "finished",
      status: "Finished",
      criticalVulnerabilities: pages.flat(),
    });
  }
});

test("uses a bounded byte buffer for streamed finished responses", async (t) => {
  const app = await httpServer(t);
  const response = finishedResponse(app, {
    scanId: "finished",
    status: "Finished",
    criticalVulnerabilities: (async function*() {})(),
  });

  assert.equal(response.readableObjectMode, false);
  assert.equal(response.readableHighWaterMark, FINISHED_RESPONSE_BUFFER_BYTES);
  response.destroy();
});

test("returns opt-in finding pages and forwards limit and cursor options", async (t) => {
  const finding = createFinding({ VulnerabilityID: "CVE-1" });
  const pages: Array<ScanPageOptions | undefined> = [];
  const app = await httpServer(t, {
    async getScan(_scanId, page) {
      pages.push(page);
      return {
        scanId: "finished",
        status: "Finished",
        criticalVulnerabilities: [finding],
        nextCursor: "41",
      };
    },
  });

  for (const query of ["limit=1", "cursor=40"]) {
    const response = await app.inject({ method: "GET", url: `/api/scan/finished?${query}` });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), {
      scanId: "finished",
      status: "Finished",
      criticalVulnerabilities: [finding],
      nextCursor: "41",
    });
  }
  assert.deepEqual(pages, [{ limit: 1 }, { cursor: "40" }]);
});

test("REST finding reservations exclude concurrent excess responses until completion", async (t) => {
  const finding = createFinding();
  const sendsStarted = deferred<void>();
  const completeSends = deferred<void>();
  let blockedSends = 2;
  let startedSends = 0;
  let serializedSends = 0;
  let serviceCalls = 0;
  const app = await httpServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  app.addHook("onSend", async (_request, _reply, payload) => {
    serializedSends += 1;
    if (blockedSends > 0) {
      blockedSends -= 1;
      startedSends += 1;
      if (startedSends === 2) sendsStarted.resolve();
      await completeSends.promise;
    }
    return payload;
  });
  const request = () => app.inject({ method: "GET", url: "/api/scan/finished?limit=1" });
  const first = request();
  const second = request();
  await sendsStarted.promise;
  const third = request();
  for (let index = 0; index < 5; index += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
  assert.equal(serializedSends, 2, "the third response must wait for a completed response reservation");
  completeSends.resolve();
  const responses = await Promise.all([first, second, third]);
  for (const response of responses) assert.equal(response.statusCode, 200, response.body);
  assert.equal(serializedSends, 3);
  assert.equal(serviceCalls, 3);
});

test("rejects invalid pagination queries before calling the service", async (t) => {
  let queries = 0;
  const app = await httpServer(t, { async getScan() { queries += 1; return undefined; } });
  for (const query of [
    "limit=0",
    "limit=501",
    "limit=1.5",
    "cursor=0",
    "cursor=-1",
    "cursor=1.5",
    "cursor=9007199254740992",
    "unknown=value",
  ]) {
    const response = await app.inject({ method: "GET", url: `/api/scan/finished?${query}` });
    assert.equal(response.statusCode, 400, query);
  }
  assert.equal(queries, 0);
});

test("does not present a mid-stream storage failure as complete JSON", async (t) => {
  const app = await httpServer(t, {
    async getScan() {
      return {
        scanId: "finished",
        status: "Finished",
        criticalVulnerabilities: (async function*() {
          yield createFinding();
          throw new Error("storage failed");
        })(),
      };
    },
  });
  await assert.rejects(
    app.inject({ method: "GET", url: "/api/scan/finished" }),
    { code: "LIGHT_ECONNRESET" },
  );
});
