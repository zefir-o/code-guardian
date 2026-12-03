import assert from "node:assert/strict";
import test from "node:test";

import {
  collectTrivyProvenance,
  parseTrivyVersionOutput,
  type TrivyProvenanceDependencies,
} from "../../scripts/memory/trivy-provenance.js";

const VERSION_OUTPUT = `Version: 0.77.0
Vulnerability DB:
  Version: 2
  UpdatedAt: 2026-12-02T19:16:36Z
  NextUpdate: 2026-12-03T01:16:36Z
  DownloadedAt: 2026-12-02T20:00:00Z
Java DB:
  Version: 1
  UpdatedAt: 2026-12-02T01:00:23Z
  NextUpdate: 2026-12-05T01:00:23Z
  DownloadedAt: 2026-12-02T20:01:00Z
`;

function dependencies(
  readVersion: () => string,
  fetchImpl: (input: URL, init: RequestInit) => Promise<Response> = async () => {
    throw new Error("unexpected fetch");
  },
): TrivyProvenanceDependencies {
  return { readVersion, fetch: fetchImpl };
}

test("parses client, vulnerability DB, and Java DB provenance", () => {
  assert.deepEqual(parseTrivyVersionOutput(VERSION_OUTPUT), {
    status: "available",
    version: "0.77.0",
    vulnerabilityDb: {
      status: "available",
      version: "2",
      updatedAt: "2026-12-02T19:16:36Z",
      nextUpdate: "2026-12-03T01:16:36Z",
      downloadedAt: "2026-12-02T20:00:00Z",
    },
    javaDb: {
      status: "available",
      version: "1",
      updatedAt: "2026-12-02T01:00:23Z",
      nextUpdate: "2026-12-05T01:00:23Z",
      downloadedAt: "2026-12-02T20:01:00Z",
    },
  });
});

test("marks missing client database sections without discarding version evidence", () => {
  const provenance = parseTrivyVersionOutput("Version: 0.77.0\n");
  assert.equal(provenance.status, "available");
  assert.equal(provenance.version, "0.77.0");
  assert.equal(provenance.vulnerabilityDb.status, "unavailable");
  assert.equal(provenance.javaDb.status, "unavailable");
});

test("collects authenticated server database evidence without recording credentials", async () => {
  let request: { url: URL; init: RequestInit } | undefined;
  const result = await collectTrivyProvenance(
    {
      TRIVY_MODE: "server",
      TRIVY_SERVERS: "https://user:password@trivy.example:4954/base/",
      TRIVY_TOKEN: "server-secret",
    },
    dependencies(
      () => VERSION_OUTPUT,
      async (url, init) => {
        request = { url, init };
        return Response.json({
          VulnerabilityDB: { Version: 2, UpdatedAt: "2026-12-03T00:00:00Z" },
          JavaDB: { Version: 1, DownloadedAt: "2026-12-03T00:01:00Z" },
        });
      },
    ),
  );

  assert.equal(request?.url.href, "https://user:password@trivy.example:4954/base/version");
  assert.deepEqual(request?.init.headers, { authorization: "Bearer server-secret" });
  assert.equal(result.servers[0]?.origin, "https://trivy.example:4954");
  assert.equal(result.servers[0]?.status, "available");
  assert.deepEqual(result.servers[0]?.vulnerabilityDb, {
    status: "available",
    version: "2",
    updatedAt: "2026-12-03T00:00:00Z",
  });
  assert.equal(result.servers[0]?.javaDb?.downloadedAt, "2026-12-03T00:01:00Z");
  assert.equal(JSON.stringify(result).includes("server-secret"), false);
  assert.equal(JSON.stringify(result).includes("password"), false);
});

test("contains optional provenance failures and redacts tokens", async () => {
  const result = await collectTrivyProvenance(
    { TRIVY_MODE: "server", TRIVY_SERVERS: "http://trivy:4954", TRIVY_TOKEN: "do-not-record" },
    dependencies(
      () => { throw new Error("client unavailable"); },
      async () => { throw new Error("request failed with do-not-record"); },
    ),
  );

  assert.equal(result.client.status, "unavailable");
  assert.equal(result.client.vulnerabilityDb.status, "unavailable");
  assert.equal(result.servers[0]?.status, "unavailable");
  assert.equal(result.servers[0]?.error, "request failed with [redacted]");
  assert.equal(JSON.stringify(result).includes("do-not-record"), false);
});

test("records HTTP and malformed server responses as unavailable metadata", async () => {
  for (const response of [new Response(null, { status: 503 }), Response.json(null)]) {
    const result = await collectTrivyProvenance(
      { TRIVY_MODE: "server", TRIVY_SERVERS: "http://trivy:4954" },
      dependencies(() => VERSION_OUTPUT, async () => response),
    );
    assert.equal(result.client.status, "available");
    assert.equal(result.servers[0]?.status, "unavailable");
  }
});
