import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../../src/config/env.js";

test("loads defaults without optional tokens", () => {
  assert.deepEqual(loadConfig({}), {
    port: 3000,
    scanWorkers: 2,
    trivyMode: "local",
    trivyServers: [],
    logLevel: "info",
  });
  assert.equal(loadConfig({ PORT: "", SCAN_WORKERS: "  " }).port, 3000);
});

test("loads explicit values and deduplicates server URLs", () => {
  assert.deepEqual(loadConfig({
    PORT: "8080",
    SCAN_WORKERS: "4",
    TRIVY_MODE: "server",
    TRIVY_SERVERS: " http://one:4954,https://two:4954,http://one:4954 ",
    API_TOKEN: "api-secret",
    TRIVY_TOKEN: "trivy-secret",
    LOG_LEVEL: "debug",
  }), {
    port: 8080,
    scanWorkers: 4,
    trivyMode: "server",
    trivyServers: ["http://one:4954", "https://two:4954"],
    apiToken: "api-secret",
    trivyToken: "trivy-secret",
    logLevel: "debug",
  });
});

test("accepts all supported log levels", () => {
  for (const logLevel of ["fatal", "error", "warn", "info", "debug", "trace", "silent"]) {
    assert.equal(loadConfig({ LOG_LEVEL: logLevel }).logLevel, logLevel);
  }
});

test("rejects invalid integer ranges and shapes", () => {
  for (const [name, values] of Object.entries({
    PORT: ["x", "1.5", "0", "65536", "-1"],
    SCAN_WORKERS: ["x", "1.5", "0", "65", "-1"],
  })) {
    for (const value of values) {
      assert.throws(() => loadConfig({ [name]: value }), new RegExp(`${name} must be an integer`));
    }
  }
});

test("rejects invalid mode, log level, and missing server pool", () => {
  assert.throws(() => loadConfig({ TRIVY_MODE: "other" }), /TRIVY_MODE must be either/);
  assert.throws(() => loadConfig({ LOG_LEVEL: "verbose" }), /LOG_LEVEL must be one of/);
  assert.throws(() => loadConfig({ TRIVY_MODE: "server" }), /TRIVY_SERVERS is required/);
  assert.throws(
    () => loadConfig({ TRIVY_MODE: "server", TRIVY_SERVERS: " , " }),
    /TRIVY_SERVERS is required/,
  );
});

test("reports malformed and non-HTTP server entries together", () => {
  assert.throws(
    () => loadConfig({ TRIVY_SERVERS: "not-a-url,ftp://server:4954" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /entry is not a valid URL: not-a-url/);
      assert.match(error.message, /entry must use http or https: ftp:\/\/server:4954/);
      return true;
    },
  );
});
