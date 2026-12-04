import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import {
  AlwaysAvailableScanner,
  TrivyServerAvailability,
} from "../../../app/dist/infrastructure/scanner/scanner-availability.js";
import { TrivyServerPool } from "../../../app/dist/infrastructure/scanner/server-pool.js";
import type { LogFields, Logger } from "../../../app/dist/service/ports/logger.js";
import { silentLogger } from "../helpers/factories.js";

class RecordingLogger implements Logger {
  readonly warnings: Array<{ message: string; fields?: LogFields }> = [];
  debug(): void {}
  info(): void {}
  warn(message: string, fields?: LogFields): void { this.warnings.push({ message, fields }); }
  error(): void {}
}

function healthyVersion(updatedAt = "2026-01-01T00:00:00Z"): Response {
  return Response.json({ VulnerabilityDB: { UpdatedAt: updatedAt } });
}

type FetchHandler = (url: string) => Promise<Response> | Response;

function mockFetch(t: TestContext, handler: FetchHandler): string[] {
  const original = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    return handler(url);
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

function createPool(
  t: TestContext,
  urls: string[] = ["http://one:4954/"],
  logger: Logger = silentLogger,
): TrivyServerPool {
  const pool = new TrivyServerPool(urls, logger, 30_000);
  t.after(() => pool.stop());
  return pool;
}

async function flushProbes(): Promise<void> {
  for (let attempt = 0; attempt < 20; attempt += 1) await Promise.resolve();
}

test("requires at least one server", () => {
  assert.throws(() => new TrivyServerPool([], silentLogger), /at least one Trivy server/);
});

test("marks servers ready only after health and a valid version response", async (t) => {
  const calls = mockFetch(t, (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : healthyVersion());
  const pool = createPool(t);
  assert.equal(pool.hasHealthyServer(), false);
  await pool.start();
  assert.equal(pool.hasHealthyServer(), true);
  assert.deepEqual(calls, ["http://one:4954/healthz", "http://one:4954/version"]);
});

test("handles network, HTTP, malformed body, and missing database readiness failures", async (t) => {
  const logger = new RecordingLogger();
  const scenarios: FetchHandler[] = [
    () => { throw new Error("network unavailable"); },
    () => new Response(null, { status: 503 }),
    (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : new Response(null, { status: 500 }),
    (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : Response.json(null),
    (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : Response.json({ VulnerabilityDB: {} }),
  ];
  for (const handler of scenarios) {
    const pool = createPool(t, ["http://one:4954"], logger);
    const calls = mockFetch(t, handler);
    await pool.start();
    assert.equal(pool.hasHealthyServer(), false);
    assert.equal(calls.length > 0, true);
    pool.stop();
  }
  assert.equal(logger.warnings.length, scenarios.length);
});

test("redacts userinfo from health and version failure logs without changing requests", async (t) => {
  const scenarios = [
    {
      stage: "health",
      handler: (url: string) => { throw new Error(`request failed for ${url}`); },
    },
    {
      stage: "version",
      handler: (url: string) => {
        if (url.endsWith("/healthz")) return new Response(null, { status: 200 });
        throw new Error(`request failed for ${url}`);
      },
    },
  ];

  for (const scenario of scenarios) {
    const logger = new RecordingLogger();
    const serverUrl = `http://${scenario.stage}-user:${scenario.stage}-password@one:4954`;
    const calls = mockFetch(t, scenario.handler);
    const pool = createPool(t, [serverUrl], logger);
    await pool.start();
    pool.stop();

    assert.equal(calls[0], `${serverUrl}/healthz`);
    const warning = logger.warnings[0];
    assert.ok(warning);
    assert.equal(warning.fields?.server, "http://one:4954/");
    assert.match(String(warning.fields?.error), /http:\/\/one:4954\/(?:healthz|version)/);
    assert.doesNotMatch(JSON.stringify(warning), /user|password/);
  }
});

test("logs database drift across healthy servers", async (t) => {
  const logger = new RecordingLogger();
  mockFetch(t, (url) => {
    if (url.endsWith("/healthz")) return new Response(null, { status: 200 });
    return healthyVersion(url.includes("one") ? "2026-01-01" : "2026-01-02");
  });
  const pool = createPool(t, ["http://one:4954", "http://two:4954"], logger);
  await pool.start();
  const drift = logger.warnings.find((entry) => entry.message.includes("UpdatedAt drift"));
  assert.ok(drift);
  assert.deepEqual(drift.fields?.databaseVersions, {
    "2026-01-01": ["http://one:4954"],
    "2026-01-02": ["http://two:4954"],
  });
});

test("redacts userinfo from database drift logs", async (t) => {
  const logger = new RecordingLogger();
  mockFetch(t, (url) => {
    if (url.endsWith("/healthz")) return new Response(null, { status: 200 });
    return healthyVersion(url.includes("one-user") ? "2026-01-01" : "2026-01-02");
  });
  const pool = createPool(t, [
    "http://one-user:one-password@one:4954",
    "http://two-user:two-password@two:4954",
  ], logger);
  await pool.start();
  const drift = logger.warnings.find((entry) => entry.message.includes("UpdatedAt drift"));
  assert.ok(drift);
  assert.deepEqual(drift.fields?.databaseVersions, {
    "2026-01-01": ["http://one:4954/"],
    "2026-01-02": ["http://two:4954/"],
  });
  assert.doesNotMatch(JSON.stringify(drift), /user|password/);
});

test("uses least load, round-robin ties, normalized URLs, and idempotent leases", async (t) => {
  mockFetch(t, (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : healthyVersion());
  const pool = createPool(t, ["http://one:4954/", "http://two:4954"]);
  await pool.start();

  const first = await pool.acquire();
  const second = await pool.acquire();
  assert.equal(first.url, "http://one:4954");
  assert.equal(second.url, "http://two:4954");

  first.release();
  first.release();
  const leastLoaded = await pool.acquire();
  assert.equal(leastLoaded.url, "http://one:4954");
  leastLoaded.release();
  const next = await pool.acquire();
  assert.equal(next.url, "http://one:4954");
  next.release();
  second.release();
});

test("waits while no server is healthy and aborts promptly", async (t) => {
  const logger = new RecordingLogger();
  mockFetch(t, () => new Response(null, { status: 503 }));
  const pool = createPool(t, ["http://one:4954"], logger);
  await pool.start();
  const controller = new AbortController();
  let settled = false;
  const waiting = pool.waitForHealthy(controller.signal).finally(() => { settled = true; });
  await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(
    logger.warnings.some((entry) => entry.message === "no healthy Trivy servers; queued scans are waiting"),
    true,
  );
  controller.abort();
  await assert.rejects(waiting, /stopped while waiting/);
});

test("rejects already-aborted waits and acquisition after stop", async (t) => {
  mockFetch(t, (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : healthyVersion());
  const pool = createPool(t);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(pool.waitForHealthy(controller.signal), /stopped while waiting/);
  await pool.start();
  pool.stop();
  await assert.rejects(pool.acquire(), /pool is stopped/);
  await pool.probeNow();
});

test("probes again on the configured interval with a controlled clock", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const calls = mockFetch(t, (url) => url.endsWith("/healthz") ? new Response(null, { status: 200 }) : healthyVersion());
  const pool = createPool(t);
  await pool.start();
  assert.equal(calls.length, 2);
  t.mock.timers.tick(30_000);
  await flushProbes();
  assert.equal(calls.length, 4);
});

test("scanner availability handles aborts and delegates server waits", async () => {
  const always = new AlwaysAvailableScanner();
  await always.waitUntilAvailable();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(always.waitUntilAvailable(controller.signal), { name: "AbortError" });

  let received: AbortSignal | undefined;
  const pool = {
    async waitForHealthy(signal?: AbortSignal): Promise<void> { received = signal; },
  } as unknown as TrivyServerPool;
  await new TrivyServerAvailability(pool).waitUntilAvailable(controller.signal);
  assert.equal(received, controller.signal);
});
