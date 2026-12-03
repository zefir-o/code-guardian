import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import pino from "pino";

import { buildHttpServer } from "../../src/controller/http-server.js";
import { validateGithubRepositoryUrl } from "../../src/domain/repository-url.js";
import type { ScanJob } from "../../src/domain/scan.js";
import { InvalidRepositoryUrlError } from "../../src/service/errors.js";
import type { FindingStore } from "../../src/service/ports/finding-store.js";
import type { JobStore } from "../../src/service/ports/job-store.js";
import type { ScanUnitOfWork } from "../../src/service/ports/unit-of-work.js";
import type { ReadinessService } from "../../src/service/readiness-service.js";
import { ScanService, type ScanPageOptions, type ScanResult } from "../../src/service/scan-service.js";
import { createFinding, createJob, silentLogger } from "../helpers/factories.js";

interface GraphqlOverrides {
  apiToken?: string;
  logger?: FastifyBaseLogger;
  submitScan?: ScanService["submitScan"];
  getScan?: ScanService["getScan"];
  isReady?: ReadinessService["isReady"];
}

async function graphqlServer(t: TestContext, overrides: GraphqlOverrides = {}): Promise<FastifyInstance> {
  const service = {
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
    logger: overrides.logger ?? pino({ level: "silent" }),
    ...(overrides.apiToken ? { apiToken: overrides.apiToken } : {}),
  });
  t.after(async () => { await app.close(); });
  return app;
}

async function graphqlRequest(
  app: FastifyInstance,
  query: string,
  variables?: Record<string, unknown>,
) {
  return app.inject({
    method: "POST",
    url: "/api/graphql",
    payload: { query, ...(variables ? { variables } : {}) },
  });
}

test("GraphQL rejects malformed documents, unknown fields, and invalid variables without service calls", async (t) => {
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async submitScan() {
      serviceCalls += 1;
      return { scanId: "unexpected", status: "Queued" };
    },
    async getScan() {
      serviceCalls += 1;
      return undefined;
    },
  });
  const requests = [
    { query: "mutation { submitScan(repositoryUrl: \"https://github.com/owner/repo\") { id }" },
    { query: "{ unknownField }" },
    {
      query: "mutation($repositoryUrl: String!) { submitScan(repositoryUrl: $repositoryUrl) { id } }",
      variables: { repositoryUrl: 42 },
    },
  ];
  for (const request of requests) {
    const response = await graphqlRequest(app, request.query, request.variables);
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0, response.body);
    assert.equal(result.data, undefined);
  }
  assert.equal(serviceCalls, 0);
});

test("GraphQL submitScan maps immediate Queued submissions and applies shared repository validation", async (t) => {
  let received = "";
  let validationCalls = 0;
  const app = await graphqlServer(t, {
    async submitScan(repositoryUrl) {
      validationCalls += 1;
      const validation = validateGithubRepositoryUrl(repositoryUrl);
      if ("error" in validation) throw new InvalidRepositoryUrlError(validation.error);
      received = validation.repositoryUrl;
      return { scanId: "scan-1", status: "Queued" };
    },
  });
  const query = "mutation($repositoryUrl: String!) { submitScan(repositoryUrl: $repositoryUrl) { id status } }";
  const accepted = await graphqlRequest(app, query, {
    repositoryUrl: "https://github.com/OWASP/NodeGoat",
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.deepEqual(accepted.json(), {
    data: { submitScan: { id: "scan-1", status: "Queued" } },
  });
  assert.equal(received, "https://github.com/OWASP/NodeGoat");

  const rejectedUrls = [
    "not a URL",
    "http://github.com/OWASP/NodeGoat",
    "https://gitlab.com/OWASP/NodeGoat",
    "https://user:password@github.com/OWASP/NodeGoat",
    "https://github.com/OWASP/NodeGoat?ref=main",
    "https://github.com/OWASP/NodeGoat#readme",
    "https://github.com/OWASP/NodeGoat/tree/main",
    "",
    "x".repeat(2049),
  ];
  for (const repositoryUrl of rejectedUrls) {
    const rejected = await graphqlRequest(app, query, { repositoryUrl });
    assert.equal(rejected.statusCode, 200, repositoryUrl);
    const result = rejected.json();
    assert.equal(result.data, null, rejected.body);
    assert.equal(result.errors[0].extensions.code, "BAD_USER_INPUT", rejected.body);
  }
  assert.equal(validationCalls, rejectedUrls.length - 1);
});

test("GraphQL submitScan logs and sanitizes unexpected service failures", async (t) => {
  const logs: string[] = [];
  const logger = pino({ level: "error" }, { write(message) { logs.push(message); } });
  const app = await graphqlServer(t, {
    logger,
    async submitScan() { throw new Error("private storage failure"); },
  });
  const response = await graphqlRequest(
    app,
    "mutation { submitScan(repositoryUrl: \"https://github.com/OWASP/NodeGoat\") { id status } }",
  );
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.equal(result.data, null);
  assert.equal(result.errors[0].message, "Internal server error");
  assert.equal(result.errors[0].extensions.code, "INTERNAL_SERVER_ERROR");
  assert.equal(response.body.includes("private storage failure"), false);
  assert.match(logs.join(""), /GraphQL scan resolver failed/);
  assert.match(logs.join(""), /private storage failure/);
});

test("GraphQL scan returns exact state metadata and finished vulnerability fields using bounded pages", async (t) => {
  const finding = createFinding();
  const results: Record<string, ScanResult> = {
    queued: { scanId: "queued", status: "Queued" },
    scanning: { scanId: "scanning", status: "Scanning" },
    failed: { scanId: "failed", status: "Failed", errorCode: "SCAN_TIMEOUT", error: "deadline" },
    finished: {
      scanId: "finished",
      status: "Finished",
      criticalVulnerabilities: [finding],
      nextCursor: "41",
    },
  };
  const pages: ScanPageOptions[] = [];
  const app = await graphqlServer(t, {
    async getScan(scanId, page) {
      assert.ok(page, "every GraphQL query must request a bounded page");
      pages.push(page);
      const result = results[scanId];
      assert.ok(result);
      return result;
    },
  });
  const query = `query($id: ID!) {
    scan(id: $id) {
      id status error errorCode criticalVulnerabilities {
        VulnerabilityID PkgName InstalledVersion FixedVersion Title Severity
      }
      nextCursor
    }
  }`;
  const expected = [
    { id: "queued", status: "Queued", error: null, errorCode: null, criticalVulnerabilities: null, nextCursor: null },
    { id: "scanning", status: "Scanning", error: null, errorCode: null, criticalVulnerabilities: null, nextCursor: null },
    {
      id: "failed", status: "Failed", error: "deadline", errorCode: "SCAN_TIMEOUT",
      criticalVulnerabilities: null, nextCursor: null,
    },
    {
      id: "finished", status: "Finished", error: null, errorCode: null,
      criticalVulnerabilities: [finding], nextCursor: "41",
    },
  ];
  for (const scan of expected) {
    const response = await graphqlRequest(app, query, { id: scan.id });
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), { data: { scan } });
  }
  assert.deepEqual(pages, expected.map(() => ({ limit: 500 })));
});

test("GraphQL scan forwards explicit limits and cursors and omits a final nextCursor", async (t) => {
  const first = createFinding({ VulnerabilityID: "CVE-1" });
  const second = createFinding({ VulnerabilityID: "CVE-2" });
  const pages: ScanPageOptions[] = [];
  const app = await graphqlServer(t, {
    async getScan(scanId, page) {
      assert.equal(scanId, "finished");
      assert.ok(page);
      pages.push(page);
      return page.cursor === "41"
        ? { scanId, status: "Finished", criticalVulnerabilities: [second] }
        : { scanId, status: "Finished", criticalVulnerabilities: [first], nextCursor: "41" };
    },
  });
  const query = `query($cursor: String) {
    scan(id: "finished", limit: 1, cursor: $cursor) {
      id status criticalVulnerabilities { VulnerabilityID Severity } nextCursor
    }
  }`;
  const firstPage = await graphqlRequest(app, query);
  assert.deepEqual(firstPage.json(), {
    data: {
      scan: {
        id: "finished",
        status: "Finished",
        criticalVulnerabilities: [{ VulnerabilityID: "CVE-1", Severity: "CRITICAL" }],
        nextCursor: "41",
      },
    },
  });
  const finalPage = await graphqlRequest(app, query, { cursor: "41" });
  assert.deepEqual(finalPage.json(), {
    data: {
      scan: {
        id: "finished",
        status: "Finished",
        criticalVulnerabilities: [{ VulnerabilityID: "CVE-2", Severity: "CRITICAL" }],
        nextCursor: null,
      },
    },
  });
  assert.deepEqual(pages, [{ limit: 1 }, { limit: 1, cursor: "41" }]);
});

test("GraphQL scan reports unknown IDs without reading findings", async (t) => {
  const app = await graphqlServer(t, { async getScan() { return undefined; } });
  const response = await graphqlRequest(app, "{ scan(id: \"missing\") { id status } }");
  assert.equal(response.statusCode, 200, response.body);
  const result = response.json();
  assert.equal(result.data.scan, null);
  assert.equal(result.errors[0].message, "Scan not found");
  assert.equal(result.errors[0].extensions.code, "NOT_FOUND");
});

test("GraphQL scan rejects invalid IDs and pagination before service calls", async (t) => {
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async getScan() {
      serviceCalls += 1;
      return undefined;
    },
  });
  const query = "query($id: ID!, $limit: Int, $cursor: String) { scan(id: $id, limit: $limit, cursor: $cursor) { id } }";
  const invalidVariables: Array<Record<string, unknown>> = [
    { id: "" },
    { id: "x".repeat(101) },
    { id: "scan", limit: 0 },
    { id: "scan", limit: 501 },
    { id: "scan", limit: 1.5 },
    { id: "scan", cursor: "" },
    { id: "scan", cursor: "0" },
    { id: "scan", cursor: "-1" },
    { id: "scan", cursor: "1.5" },
    { id: "scan", cursor: "not-a-cursor" },
    { id: "scan", cursor: "9007199254740992" },
  ];
  for (const variables of invalidVariables) {
    const response = await graphqlRequest(app, query, variables);
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.ok(Array.isArray(result.errors) && result.errors.length > 0, JSON.stringify(variables));
  }
  assert.equal(serviceCalls, 0);
});

test("GraphQL shares bearer authentication, rejects GET execution, and preserves probes", async (t) => {
  let submissions = 0;
  const app = await graphqlServer(t, {
    apiToken: "secret",
    async submitScan() {
      submissions += 1;
      return { scanId: "scan-1", status: "Queued" };
    },
  });
  const query = "mutation { submitScan(repositoryUrl: \"https://github.com/OWASP/NodeGoat\") { id status } }";
  for (const authorization of [undefined, "Bearer wrong", "Basic secret"]) {
    const response = await app.inject({
      method: "POST",
      url: "/api/graphql",
      payload: { query },
      ...(authorization ? { headers: { authorization } } : {}),
    });
    assert.equal(response.statusCode, 401);
    assert.deepEqual(response.json(), { error: "unauthorized" });
  }
  const get = await app.inject({
    method: "GET",
    url: "/api/graphql?query=%7B%20scan(id%3A%20%5C%22scan-1%5C%22)%20%7B%20id%20%7D%20%7D",
    headers: { authorization: "Bearer secret" },
  });
  assert.equal(get.statusCode, 404);
  assert.equal(submissions, 0);

  const health = await app.inject({ method: "GET", url: "/health" });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: "ok" });
  const ready = await app.inject({
    method: "GET", url: "/ready", headers: { authorization: "Bearer secret" },
  });
  assert.equal(ready.statusCode, 200);
  assert.deepEqual(ready.json(), { status: "ready" });

  const accepted = await app.inject({
    method: "POST",
    url: "/api/graphql",
    payload: { query },
    headers: { authorization: "Bearer secret" },
  });
  assert.equal(accepted.statusCode, 200, accepted.body);
  assert.deepEqual(accepted.json(), { data: { submitScan: { id: "scan-1", status: "Queued" } } });
  assert.equal(submissions, 1);
});

test("GraphQL registration preserves REST submission and retrieval", async (t) => {
  const app = await graphqlServer(t, {
    async submitScan(repositoryUrl) {
      assert.equal(repositoryUrl, "https://github.com/OWASP/NodeGoat");
      return { scanId: "rest-1", status: "Queued" };
    },
    async getScan(scanId, page) {
      assert.equal(scanId, "rest-1");
      assert.equal(page, undefined);
      return { scanId, status: "Scanning" };
    },
  });
  const submitted = await app.inject({
    method: "POST",
    url: "/api/scan",
    payload: { repositoryUrl: "https://github.com/OWASP/NodeGoat" },
  });
  assert.equal(submitted.statusCode, 202);
  assert.deepEqual(submitted.json(), { scanId: "rest-1", status: "Queued" });
  const retrieved = await app.inject({ method: "GET", url: "/api/scan/rest-1" });
  assert.equal(retrieved.statusCode, 200);
  assert.deepEqual(retrieved.json(), { scanId: "rest-1", status: "Scanning" });
});

test("GraphQL submits and retrieves a scan end to end through the real service", async (t) => {
  const jobsById = new Map<string, ScanJob>();
  const unused = async (): Promise<never> => { throw new Error("unexpected persistence call"); };
  const jobs: JobStore = {
    async createJob(input) {
      const job = createJob(input);
      jobsById.set(job.id, job);
      return job;
    },
    async getJob(id) { return jobsById.get(id); },
    findNextQueued: unused,
    listByStatus: unused,
    updateStatus: unused,
    async ping() {},
  };
  const finding = createFinding({ VulnerabilityID: "CVE-E2E" });
  const findings: FindingStore = {
    appendBatch: unused,
    async getPage(scanId, cursor, limit) {
      assert.equal(scanId, "e2e-scan");
      assert.equal(cursor, undefined);
      assert.equal(limit, 1);
      return { findings: [finding] };
    },
    async count() { return 1; },
  };
  const unitOfWork: ScanUnitOfWork = {
    run: (work) => work({ jobs, audit: { async record() {} } }),
  };
  const service = new ScanService(jobs, findings, unitOfWork, silentLogger, () => "e2e-scan");
  const app = await buildHttpServer({
    service,
    readiness: { async isReady() { return true; } } as ReadinessService,
    logger: pino({ level: "silent" }),
  });
  t.after(async () => { await app.close(); });

  const submitted = await graphqlRequest(
    app,
    "mutation { submitScan(repositoryUrl: \"https://github.com/OWASP/NodeGoat\") { id status } }",
  );
  assert.equal(submitted.statusCode, 200, submitted.body);
  assert.deepEqual(submitted.json(), {
    data: { submitScan: { id: "e2e-scan", status: "Queued" } },
  });

  const queued = await graphqlRequest(app, "{ scan(id: \"e2e-scan\") { id status criticalVulnerabilities { VulnerabilityID } } }");
  assert.deepEqual(queued.json(), {
    data: { scan: { id: "e2e-scan", status: "Queued", criticalVulnerabilities: null } },
  });

  const queuedJob = jobsById.get("e2e-scan");
  assert.ok(queuedJob);
  jobsById.set(queuedJob.id, { ...queuedJob, status: "Finished" });
  const finished = await graphqlRequest(
    app,
    `{
      scan(id: "e2e-scan", limit: 1) {
        id status nextCursor
        criticalVulnerabilities { VulnerabilityID PkgName InstalledVersion FixedVersion Title Severity }
      }
    }`,
  );
  assert.equal(finished.statusCode, 200, finished.body);
  assert.deepEqual(finished.json(), {
    data: {
      scan: {
        id: "e2e-scan",
        status: "Finished",
        nextCursor: null,
        criticalVulnerabilities: [finding],
      },
    },
  });
});
