import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { FastifyBaseLogger, FastifyInstance } from "../../../app/node_modules/fastify/fastify.js";
import pino from "../../../app/node_modules/pino/pino.js";

import { buildHttpServer } from "../../../app/dist/controller/http-server.js";
import { RepositoryUrlPolicy } from "../../../app/dist/domain/repository-url.js";
import type { ScanJob } from "../../../app/dist/domain/scan.js";
import { InvalidRepositoryUrlError, ScanSubmissionOverloadError } from "../../../app/dist/service/errors.js";
import type { FindingStore } from "../../../app/dist/service/ports/finding-store.js";
import type { JobStore } from "../../../app/dist/service/ports/job-store.js";
import type { ScanUnitOfWork } from "../../../app/dist/service/ports/unit-of-work.js";
import type { ReadinessService } from "../../../app/dist/service/readiness-service.js";
import { ScanService, type ScanPageOptions, type ScanResult } from "../../../app/dist/service/scan-service.js";
import { createFinding, createJob, deferred, silentLogger } from "../helpers/factories.js";

interface GraphqlOverrides {
  apiToken?: string;
  logger?: FastifyBaseLogger;
  submitScan?: ScanService["submitScan"];
  getScan?: ScanService["getScan"];
  getScanMetadata?: ScanService["getScanMetadata"];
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
    async getScanMetadata(scanId: string): ReturnType<ScanService["getScanMetadata"]> {
      if (overrides.getScanMetadata) return overrides.getScanMetadata(scanId);
      throw new Error("unexpected metadata query");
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

async function flushRequestTurns(): Promise<void> {
  for (let index = 0; index < 5; index += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
  }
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
    async getScanMetadata() {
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

test("GraphQL rejects excessive root fields, finding fan-out, and mutations before service calls", async (t) => {
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async submitScan() {
      serviceCalls += 1;
      return { scanId: "unexpected", status: "Queued" };
    },
    async getScan(scanId) {
      serviceCalls += 1;
      return { scanId, status: "Finished", criticalVulnerabilities: [] };
    },
    async getScanMetadata(scanId) {
      serviceCalls += 1;
      return { scanId, status: "Queued" };
    },
  });
  const aliases = Array.from({ length: 11 }, (_, index) =>
    `scan${index}: scan(id: "scan-${index}") { id status }`);
  const vulnerabilityAliases = Array.from({ length: 9 }, (_, index) => `alias${index}: VulnerabilityID`);
  const requests = [
    {
      query: `{ scan(id: "amplified", limit: 500) { criticalVulnerabilities { ${vulnerabilityAliases.join("\n")} } } }`,
      expectedMessage: "at most 4096 expanded response fields",
    },
    {
      query: `{ ${aliases.join("\n")} }`,
      expectedMessage: "at most 10 root fields",
    },
    {
      query: `
        query($limit: Int!) {
          first: scan(id: "first", limit: $limit) { ...FindingPage }
          second: scan(id: "second", limit: $limit) { ...FindingPage }
        }
        fragment FindingPage on Scan { criticalVulnerabilities { VulnerabilityID } }
      `,
      variables: { limit: 300 },
      expectedMessage: "at most 500 findings in total",
    },
    {
      query: `
        {
          scan(id: "nested", limit: 300) {
            first: criticalVulnerabilities { VulnerabilityID }
            ...SecondFindingPage
          }
        }
        fragment SecondFindingPage on Scan {
          second: criticalVulnerabilities { VulnerabilityID }
        }
      `,
      expectedMessage: "at most 500 findings in total",
    },
    {
      query: `
        {
          scan(id: "merged", limit: 300) {
            id
            criticalVulnerabilities { VulnerabilityID }
          }
          scan(id: "merged", limit: 300) {
            status
            second: criticalVulnerabilities { VulnerabilityID }
          }
        }
      `,
      expectedMessage: "at most 500 findings in total",
    },
    {
      query: `mutation {
        first: submitScan(repositoryUrl: "https://github.com/owner/first") { id }
        second: submitScan(repositoryUrl: "https://github.com/owner/second") { id }
      }`,
      expectedMessage: "at most 1 mutation",
    },
  ];
  for (const request of requests) {
    const response = await graphqlRequest(app, request.query, request.variables);
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.equal(result.data, undefined, response.body);
    assert.equal(result.errors[0].extensions.code, "BAD_USER_INPUT", response.body);
    assert.match(result.errors[0].message, new RegExp(request.expectedMessage));
  }
  assert.equal(serviceCalls, 0);
});

test("GraphQL rejects worst-case finding alias byte amplification before resolver execution", async (t) => {
  let serviceCalls = 0;
  const largeFinding = createFinding({ Title: "\u0000".repeat(1024 ** 2 - 512) });
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      return { scanId, status: "Finished", criticalVulnerabilities: [largeFinding] };
    },
  });
  const fullFindingFields = "VulnerabilityID PkgName InstalledVersion FixedVersion Title Severity";
  const requests = [
    {
      query: `
        query Amplified($limit: Int!) {
          scan(id: "amplified", limit: $limit) { ...FindingPage }
        }
        fragment FindingPage on Scan {
          criticalVulnerabilities {
            firstTitle: Title
            secondTitle: Title
            thirdTitle: Title
          }
        }
      `,
      variables: { limit: 1 },
    },
    {
      query: `{
        first: scan(id: "first", limit: 1) { criticalVulnerabilities { ${fullFindingFields} } }
        second: scan(id: "second", limit: 1) { criticalVulnerabilities { ${fullFindingFields} } }
        third: scan(id: "third", limit: 1) { criticalVulnerabilities { ${fullFindingFields} } }
      }`,
    },
  ];
  for (const request of requests) {
    const response = await graphqlRequest(app, request.query, request.variables);
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.equal(result.data, undefined, response.body);
    assert.equal(result.errors[0].extensions.code, "BAD_USER_INPUT", response.body);
    assert.match(result.errors[0].message, /estimated serialized response bytes/);
  }
  assert.equal(serviceCalls, 0);
});

test("GraphQL accepts small valid finding aliases and preserves their serialized values", async (t) => {
  let serviceCalls = 0;
  const finding = createFinding({ Title: "\u0000small\"" });
  const app = await graphqlServer(t, {
    async getScan(scanId, page) {
      serviceCalls += 1;
      assert.deepEqual(page, { limit: 1 });
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  const response = await graphqlRequest(app, `
    query SmallAliases($limit: Int!) {
      result: scan(id: "small", limit: $limit) { ...AliasedFindingPage }
    }
    fragment AliasedFindingPage on Scan {
      criticalVulnerabilities {
        firstTitle: Title
        secondTitle: Title
        VulnerabilityID
      }
    }
  `, { limit: 1 });
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    data: {
      result: {
        criticalVulnerabilities: [{
          firstTitle: finding.Title,
          secondTitle: finding.Title,
          VulnerabilityID: finding.VulnerabilityID,
        }],
      },
    },
  });
  assert.equal(serviceCalls, 1);
});

test("GraphQL accepts repeated fixed-value finding aliases with exact output", async (t) => {
  let serviceCalls = 0;
  const finding = createFinding();
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  const response = await graphqlRequest(app, `{
    scan(id: "fixed", limit: 1) {
      criticalVulnerabilities {
        firstSeverity: Severity
        secondSeverity: Severity
        thirdSeverity: Severity
        firstType: __typename
        secondType: __typename
        thirdType: __typename
      }
    }
  }`);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), {
    data: {
      scan: {
        criticalVulnerabilities: [{
          firstSeverity: "CRITICAL",
          secondSeverity: "CRITICAL",
          thirdSeverity: "CRITICAL",
          firstType: "Vulnerability",
          secondType: "Vulnerability",
          thirdType: "Vulnerability",
        }],
      },
    },
  });
  assert.equal(serviceCalls, 1);
});

test("GraphQL aggregate reservations exclude concurrent near-limit execution until response completion", async (t) => {
  const finding = createFinding();
  const sendStarted = deferred<void>();
  const completeFirstSend = deferred<void>();
  let blockFirstSend = true;
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  app.addHook("onSend", async (_request, _reply, payload) => {
    if (blockFirstSend) {
      blockFirstSend = false;
      sendStarted.resolve();
      await completeFirstSend.promise;
    }
    return payload;
  });
  const query = `{
    scan(id: "near-limit", limit: 1) {
      criticalVulnerabilities { firstTitle: Title secondTitle: Title }
    }
  }`;
  const first = graphqlRequest(app, query);
  await sendStarted.promise;
  const second = graphqlRequest(app, query);
  await flushRequestTurns();
  assert.equal(serviceCalls, 1, "the second operation must wait through first-response serialization");
  completeFirstSend.resolve();
  const responses = await Promise.all([first, second]);
  for (const response of responses) {
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().data.scan.criticalVulnerabilities[0].firstTitle, finding.Title);
  }
  assert.equal(serviceCalls, 2);
});

test("GraphQL response close and execution errors release aggregate reservations", async (t) => {
  const finding = createFinding();
  const abortedResolverStarted = deferred<void>();
  const finishAbortedResolver = deferred<void>();
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      if (scanId === "aborted") {
        abortedResolverStarted.resolve();
        await finishAbortedResolver.promise;
      }
      if (scanId === "failure") throw new Error("expected failure");
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  const query = (scanId: string): string => `{
    scan(id: "${scanId}", limit: 1) {
      criticalVulnerabilities { firstTitle: Title secondTitle: Title }
    }
  }`;
  const rawRequests: Array<{ emit: (event: "close") => void }> = [];
  let serializedResponses = 0;
  app.addHook("onRequest", async (request) => { rawRequests.push(request.raw); });
  app.addHook("onSend", async (_request, _reply, payload) => {
    serializedResponses += 1;
    return payload;
  });
  const aborted = graphqlRequest(app, query("aborted"));
  await abortedResolverStarted.promise;
  assert.ok(rawRequests[0]);
  rawRequests[0].emit("close");
  await assert.rejects(aborted);
  const afterClose = graphqlRequest(app, query("after-close"));
  await flushRequestTurns();
  assert.equal(serviceCalls, 1, "early close must not admit work before aborted execution settles");
  assert.equal(serializedResponses, 0);
  finishAbortedResolver.resolve();
  const closedResponse = await afterClose;
  assert.equal(closedResponse.statusCode, 200, closedResponse.body);
  assert.equal(closedResponse.json().data.scan.criticalVulnerabilities[0].secondTitle, finding.Title);
  await flushRequestTurns();
  assert.equal(serializedResponses, 1, "the aborted late result must not reach serialization");

  const failed = await graphqlRequest(app, query("failure"));
  assert.equal(failed.statusCode, 200, failed.body);
  assert.equal(failed.json().errors[0].extensions.code, "INTERNAL_SERVER_ERROR");
  const afterError = await graphqlRequest(app, query("after-error"));
  assert.equal(afterError.statusCode, 200, afterError.body);
  assert.equal(afterError.json().data.scan.criticalVulnerabilities[0].firstTitle, finding.Title);
  assert.equal(serviceCalls, 4);
  assert.equal(serializedResponses, 3);
});

test("GraphQL timeout retains capacity until execution settles and discards the late result", async (t) => {
  const finding = createFinding();
  const timedResolverStarted = deferred<void>();
  const finishTimedResolver = deferred<void>();
  let serviceCalls = 0;
  let serializedResponses = 0;
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      if (scanId === "timed-out") {
        timedResolverStarted.resolve();
        await finishTimedResolver.promise;
      }
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  app.addHook("onSend", async (_request, _reply, payload) => {
    serializedResponses += 1;
    return payload;
  });
  const query = (scanId: string): string => `{
    scan(id: "${scanId}", limit: 1) {
      criticalVulnerabilities { firstTitle: Title secondTitle: Title }
    }
  }`;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timedOut = graphqlRequest(app, query("timed-out"));
  await timedResolverStarted.promise;
  t.mock.timers.tick(30_000);
  await assert.rejects(timedOut);
  t.mock.timers.reset();

  const next = graphqlRequest(app, query("after-timeout"));
  await flushRequestTurns();
  assert.equal(serviceCalls, 1, "timeout close must not release before execution settlement");
  assert.equal(serializedResponses, 0);
  finishTimedResolver.resolve();
  const response = await next;
  assert.equal(response.statusCode, 200, response.body);
  await flushRequestTurns();
  assert.equal(serviceCalls, 2);
  assert.equal(serializedResponses, 1, "the timed-out late result must not reach serialization");
});

test("GraphQL repeated aborts coordinate execution settlement and response close", async (t) => {
  const finding = createFinding();
  let resolverStarted = deferred<void>();
  let finishResolver = deferred<void>();
  let serviceCalls = 0;
  let serializedResponses = 0;
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      if (scanId.startsWith("aborted")) {
        resolverStarted.resolve();
        await finishResolver.promise;
      }
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  const rawRequests: Array<{ emit: (event: "close") => void }> = [];
  app.addHook("onRequest", async (request) => { rawRequests.push(request.raw); });
  app.addHook("onSend", async (_request, _reply, payload) => {
    serializedResponses += 1;
    return payload;
  });
  const query = (scanId: string): string => `{
    scan(id: "${scanId}", limit: 1) {
      criticalVulnerabilities { firstTitle: Title secondTitle: Title }
    }
  }`;
  for (let index = 0; index < 3; index += 1) {
    resolverStarted = deferred<void>();
    finishResolver = deferred<void>();
    const aborted = graphqlRequest(app, query(`aborted-${index}`));
    await resolverStarted.promise;
    const request = rawRequests.at(-1);
    assert.ok(request);
    request.emit("close");
    await assert.rejects(aborted);

    const next = graphqlRequest(app, query(`next-${index}`));
    await flushRequestTurns();
    assert.equal(serviceCalls, index * 2 + 1);
    finishResolver.resolve();
    assert.equal((await next).statusCode, 200);
    await flushRequestTurns();
    assert.equal(serviceCalls, index * 2 + 2);
    assert.equal(serializedResponses, index + 1);
  }
});

test("GraphQL bounds response-gate waiters and aborts queued requests safely", async (t) => {
  const finding = createFinding();
  const firstResolverStarted = deferred<void>();
  const finishFirstResolver = deferred<void>();
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async getScan(scanId) {
      serviceCalls += 1;
      firstResolverStarted.resolve();
      await finishFirstResolver.promise;
      return { scanId, status: "Finished", criticalVulnerabilities: [finding] };
    },
  });
  const query = `{
    scan(id: "near-limit", limit: 1) {
      criticalVulnerabilities { firstTitle: Title secondTitle: Title }
    }
  }`;
  const rawRequests: Array<{ emit: (event: "close") => void }> = [];
  app.addHook("onRequest", async (request) => { rawRequests.push(request.raw); });
  const first = graphqlRequest(app, query);
  await firstResolverStarted.promise;
  const waiting = Array.from({ length: 4 }, () => graphqlRequest(app, query));
  await flushRequestTurns();
  const waitingRequests = rawRequests.slice(1);
  const overloaded = await graphqlRequest(app, query);
  assert.equal(overloaded.statusCode, 503, overloaded.body);
  assert.equal(overloaded.headers["retry-after"], "1");
  assert.equal(overloaded.json().errors[0].extensions.code, "SERVICE_UNAVAILABLE");
  assert.equal(serviceCalls, 1);

  for (const request of waitingRequests) request.emit("close");
  const aborted = await Promise.allSettled(waiting);
  assert.ok(aborted.every((result) => result.status === "rejected"));
  finishFirstResolver.resolve();
  assert.equal((await first).statusCode, 200);
  assert.equal(serviceCalls, 1);
});

test("GraphQL rejects deeply nested inline and named fragments without executing resolvers", async (t) => {
  let serviceCalls = 0;
  const app = await graphqlServer(t, {
    async getScan() {
      serviceCalls += 1;
      return undefined;
    },
    async getScanMetadata() {
      serviceCalls += 1;
      return undefined;
    },
  });
  let inlineSelection = "id";
  for (let index = 0; index < 60; index += 1) {
    inlineSelection = `... on Scan { ${inlineSelection} }`;
  }
  const namedFragments = Array.from({ length: 60 }, (_, index) =>
    index === 59
      ? `fragment Fragment${index} on Scan { id }`
      : `fragment Fragment${index} on Scan { ...Fragment${index + 1} }`);
  const unusedFragments = Array.from({ length: 60 }, (_, index) =>
    index === 59
      ? `fragment Unused${index} on Scan { id }`
      : `fragment Unused${index} on Scan { ...Unused${index + 1} }`);
  const queries = [
    `{ scan(id: "deep") { ${inlineSelection} } }`,
    `{ scan(id: "deep") { ...Fragment0 } } ${namedFragments.join("\n")}`,
    `{ scan(id: "deep") { id } } ${unusedFragments.join("\n")}`,
    `{ scan(id: "deep") { id } }
      fragment CycleA on Scan { ...CycleB }
      fragment CycleB on Scan { ...CycleA }`,
  ];
  for (const query of queries) {
    const response = await graphqlRequest(app, query);
    assert.equal(response.statusCode, 200, response.body);
    const result = response.json();
    assert.equal(result.data, undefined, response.body);
    assert.equal(result.errors[0].extensions.code, "BAD_USER_INPUT", response.body);
    assert.match(result.errors[0].message, /nesting depth 50/);
  }
  assert.equal(serviceCalls, 0);
});

test("GraphQL bounds repeated fragment DAG expansion and preserves valid results", async (t) => {
  let metadataCalls = 0;
  const app = await graphqlServer(t, {
    async getScanMetadata(scanId) {
      metadataCalls += 1;
      return { scanId, status: "Finished" };
    },
  });
  const fragments = Array.from({ length: 47 }, (_, index) =>
    index === 46
      ? `fragment Wide${index} on Scan { id }`
      : `fragment Wide${index} on Scan { ...Wide${index + 1} ...Wide${index + 1} }`);
  const response = await graphqlRequest(
    app,
    `{ scan(id: "wide") { ...Wide0 } } ${fragments.join("\n")}`,
  );
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json(), { data: { scan: { id: "wide" } } });
  assert.equal(metadataCalls, 1);
});

test("GraphQL submitScan maps immediate Queued submissions and applies shared repository validation", async (t) => {
  let received = "";
  let validationCalls = 0;
  const repositoryUrls = new RepositoryUrlPolicy();
  const app = await graphqlServer(t, {
    async submitScan(repositoryUrl) {
      validationCalls += 1;
      const validation = repositoryUrls.validate(repositoryUrl);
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

test("GraphQL submitScan returns 503, Retry-After, and SERVICE_UNAVAILABLE when overloaded", async (t) => {
  const app = await graphqlServer(t, {
    async submitScan() { throw new ScanSubmissionOverloadError(); },
  });
  const response = await graphqlRequest(
    app,
    "mutation { submitScan(repositoryUrl: \"https://github.com/OWASP/NodeGoat\") { id status } }",
  );
  assert.equal(response.statusCode, 503, response.body);
  assert.equal(response.headers["retry-after"], "1");
  const result = response.json();
  assert.equal(result.data, null);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].message, "scan submission backlog is full");
  assert.equal(result.errors[0].extensions.code, "SERVICE_UNAVAILABLE");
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

test("GraphQL treats literal and variable null pagination arguments as omitted", async (t) => {
  const pages: ScanPageOptions[] = [];
  const app = await graphqlServer(t, {
    async getScan(scanId, page) {
      assert.equal(scanId, "finished");
      assert.ok(page);
      pages.push(page);
      return { scanId, status: "Finished", criticalVulnerabilities: [] };
    },
  });
  const selection = "{ id status criticalVulnerabilities { VulnerabilityID } nextCursor }";
  const responses = [
    await graphqlRequest(
      app,
      `{ scan(id: "finished", limit: null, cursor: null) ${selection} }`,
    ),
    await graphqlRequest(
      app,
      `query($limit: Int, $cursor: String) {
        scan(id: "finished", limit: $limit, cursor: $cursor) ${selection}
      }`,
      { limit: null, cursor: null },
    ),
  ];
  for (const response of responses) {
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), {
      data: {
        scan: {
          id: "finished",
          status: "Finished",
          criticalVulnerabilities: [],
          nextCursor: null,
        },
      },
    });
  }
  assert.deepEqual(pages, [{ limit: 500 }, { limit: 500 }]);
});

test("GraphQL scan reports unknown IDs without reading findings", async (t) => {
  const app = await graphqlServer(t, { async getScanMetadata() { return undefined; } });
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
    async getScanMetadata() {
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
    async countQueued() { return [...jobsById.values()].filter((job) => job.status === "Queued").length; },
    findNextQueued: unused,
    listByStatus: unused,
    updateStatus: unused,
    async ping() {},
  };
  const finding = createFinding({ VulnerabilityID: "CVE-E2E" });
  let findingReads = 0;
  const findings: FindingStore = {
    appendBatch: unused,
    async getPage(scanId, cursor, limit) {
      findingReads += 1;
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
  const metadata = await graphqlRequest(app, `
    query { scan(id: "e2e-scan") { ...ScanMetadata } }
    fragment ScanMetadata on Scan { id status }
  `);
  assert.equal(metadata.statusCode, 200, metadata.body);
  assert.deepEqual(metadata.json(), {
    data: { scan: { id: "e2e-scan", status: "Finished" } },
  });
  assert.equal(findingReads, 0);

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
  assert.equal(findingReads, 1);
});
