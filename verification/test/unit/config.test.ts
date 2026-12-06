import assert from "node:assert/strict";
import test from "node:test";

import { loadConfig } from "../../../app/dist/config/env.js";

test("loads defaults without optional tokens", () => {
  assert.deepEqual(loadConfig({}), {
    port: 3000,
    scanWorkers: 2,
    apiConcurrency: 16,
    apiMaxPendingSubmissions: 1_024,
    apiMaxQueuedJobs: 100_000,
    cloneTimeoutMs: 300_000,
    cloneMaxBytes: 1024 ** 3,
    cloneMaxEntries: 1_000_000,
    trivyTimeoutMs: 900_000,
    shutdownTimeoutMs: 30_000,
    reportMaxVulnerabilityBytes: 1024 ** 2,
    repositoryUrlPatterns: ["https://github.com/*/*"],
    trivyMode: "local",
    trivyServers: [],
    logLevel: "info",
  });
  assert.equal(loadConfig({ PORT: "", SCAN_WORKERS: "  " }).port, 3000);
});

test("loads explicit values and deduplicates server and repository URL entries", () => {
  assert.deepEqual(loadConfig({
    PORT: "8080",
    SCAN_WORKERS: "4",
    API_CONCURRENCY: "8",
    API_MAX_PENDING_SUBMISSIONS: "2048",
    API_MAX_QUEUED_JOBS: "5000",
    CLONE_TIMEOUT_MS: "600000",
    CLONE_MAX_BYTES: "2097152",
    CLONE_MAX_ENTRIES: "250000",
    TRIVY_TIMEOUT_MS: "36000000",
    SHUTDOWN_TIMEOUT_MS: "15000",
    REPORT_MAX_VULNERABILITY_BYTES: "1048576",
    REPOSITORY_URL_PATTERNS: " https://github.com/*,https://git.example.com/team/*,https://github.com/* ",
    TRIVY_MODE: "server",
    TRIVY_SERVERS: " http://one:4954,https://two:4954,http://one:4954 ",
    API_TOKEN: "api-secret",
    TRIVY_TOKEN: "trivy-secret",
    LOG_LEVEL: "debug",
  }), {
    port: 8080,
    scanWorkers: 4,
    apiConcurrency: 8,
    apiMaxPendingSubmissions: 2_048,
    apiMaxQueuedJobs: 5_000,
    cloneTimeoutMs: 600_000,
    cloneMaxBytes: 2 * 1024 ** 2,
    cloneMaxEntries: 250_000,
    trivyTimeoutMs: 36_000_000,
    shutdownTimeoutMs: 15_000,
    reportMaxVulnerabilityBytes: 1024 ** 2,
    repositoryUrlPatterns: ["https://github.com/*", "https://git.example.com/team/*"],
    trivyMode: "server",
    trivyServers: ["http://one:4954", "https://two:4954"],
    apiToken: "api-secret",
    trivyToken: "trivy-secret",
    logLevel: "debug",
  });
});

test("rejects invalid repository URL patterns without exposing credentials", () => {
  assert.throws(
    () => loadConfig({ REPOSITORY_URL_PATTERNS: "https://user:config-password@github.com/*/*" }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /REPOSITORY_URL_PATTERNS entries must not contain credentials/);
      assert.doesNotMatch(error.message, /config-password/);
      return true;
    },
  );
  assert.throws(() => loadConfig({ REPOSITORY_URL_PATTERNS: " , " }), /at least one entry is required/);
  assert.throws(() => loadConfig({ REPOSITORY_URL_PATTERNS: "http://github.com/*/*" }), /must use https/);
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
    API_CONCURRENCY: ["x", "1.5", "0", "1025", "-1"],
    API_MAX_PENDING_SUBMISSIONS: ["x", "1.5", "0", "1000001", "-1"],
    API_MAX_QUEUED_JOBS: ["x", "1.5", "0", "1000001", "-1"],
    CLONE_TIMEOUT_MS: ["x", "1.5", "999", "86400001", "-1"],
    CLONE_MAX_BYTES: ["x", "1.5", "1048575", "1099511627777", "-1"],
    CLONE_MAX_ENTRIES: ["x", "1.5", "0", "100000001", "-1"],
    TRIVY_TIMEOUT_MS: ["x", "1.5", "999", "86400001", "-1"],
    SHUTDOWN_TIMEOUT_MS: ["x", "1.5", "0", "600001", "-1"],
    REPORT_MAX_VULNERABILITY_BYTES: ["x", "1.5", "0", "1073741825", "-1"],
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

test("redacts URL userinfo from malformed and non-HTTP server validation errors", () => {
  assert.throws(
    () => loadConfig({
      TRIVY_SERVERS: "ftp://config-user:config-password@server:4954/path,http://config-user:config-password@",
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, /config-user|config-password/);
      assert.match(error.message, /entry must use http or https: ftp:\/\/server:4954\/path/);
      assert.match(error.message, /entry is not a valid URL: http:\/\/\[redacted\]@/);
      return true;
    },
  );
});
