import assert from "node:assert/strict";
import test from "node:test";

import { criticalVulnerabilityFromUnknown } from "../../../app/dist/domain/critical-vulnerability.js";
import { RepositoryUrlPolicy } from "../../../app/dist/domain/repository-url.js";

const defaultRepositoryUrls = new RepositoryUrlPolicy();

test("accepts canonical GitHub repository URLs and normalizes them by default", () => {
  for (const value of [
    "https://github.com/OWASP/NodeGoat",
    "https://github.com/OWASP/NodeGoat/",
    "https://github.com/owasp/node-goat.git",
    "https://github.com:443/OWASP/NodeGoat",
  ]) {
    assert.deepEqual(defaultRepositoryUrls.validate(value), {
      repositoryUrl: new URL(value).toString(),
    });
  }
});

test("rejects malformed or unsafe repository URLs", () => {
  const cases: Array<[string, string]> = [
    ["not a URL", "valid URL"],
    ["http://github.com/OWASP/NodeGoat", "must use https"],
    ["https://example.com/OWASP/NodeGoat", "host is not allowed"],
    ["https://github.com.evil.example/OWASP/NodeGoat", "host is not allowed"],
    ["https://user@github.com/OWASP/NodeGoat", "must not contain credentials"],
    ["https://user:pass@github.com/OWASP/NodeGoat", "must not contain credentials"],
    ["https://github.com/OWASP/NodeGoat?ref=main", "query or fragment"],
    ["https://github.com/OWASP/NodeGoat#readme", "query or fragment"],
    ["https://github.com/OWASP", "path does not match"],
    ["https://github.com/OWASP//NodeGoat", "path does not match"],
    ["https://github.com/OWASP/NodeGoat/issues", "path does not match"],
    ["https://github.com/OWASP/%2E%2E", "path does not match"],
  ];
  for (const [value, message] of cases) {
    const result = defaultRepositoryUrls.validate(value);
    assert.ok("error" in result, value);
    assert.match(result.error, new RegExp(message));
  }
});

test("matches configured hosts, fixed segments, wildcards, and ports", () => {
  const policy = new RepositoryUrlPolicy([
    "https://github.com/*",
    "https://git.example.com/team/*",
    "https://git.example.com:8443/*/*/",
  ]);
  for (const value of [
    "https://github.com/OWASP",
    "https://git.example.com/team/project",
    "https://git.example.com/team/project/",
    "https://git.example.com:8443/owner/project",
  ]) {
    assert.deepEqual(policy.validate(value), { repositoryUrl: new URL(value).toString() });
  }
  for (const value of [
    "https://github.com/OWASP/NodeGoat",
    "https://git.example.com/other/project",
    "https://git.example.com/team/project/issues",
    "https://git.example.com:443/owner/project",
  ]) {
    assert.ok("error" in policy.validate(value), value);
  }
});

test("rejects invalid or unsafe repository URL patterns", () => {
  for (const patterns of [
    [],
    ["github.com/*/*"],
    ["http://github.com/*/*"],
    ["https://user:password@github.com/*/*"],
    ["https://github.com/*/*?ref=main"],
    ["https://github.com/*/*#readme"],
    ["https://*.github.com/*/*"],
    ["https://127.0.0.1/*/*"],
    ["https://[::1]/*/*"],
    ["https://github.com/"],
    ["https://github.com/owner//*"],
    ["https://github.com/own*/*"],
  ]) {
    assert.throws(() => new RepositoryUrlPolicy(patterns), JSON.stringify(patterns));
  }
});

test("returns undefined for non-critical and non-object report values", () => {
  for (const value of [null, undefined, "CRITICAL", 42, [], {}, { Severity: "HIGH" }]) {
    assert.equal(criticalVulnerabilityFromUnknown(value), undefined);
  }
});

test("normalizes optional nullable CRITICAL fields", () => {
  const base = {
    VulnerabilityID: "CVE-1",
    PkgName: "pkg",
    InstalledVersion: "1",
    Severity: "CRITICAL",
  };
  assert.deepEqual(criticalVulnerabilityFromUnknown(base), {
    ...base,
    FixedVersion: null,
    Title: null,
  });
  assert.equal(
    criticalVulnerabilityFromUnknown({ ...base, FixedVersion: "2", Title: "title" })?.FixedVersion,
    "2",
  );
});

test("returns undefined for malformed required and optional CRITICAL fields", () => {
  const base = {
    VulnerabilityID: "CVE-1",
    PkgName: "pkg",
    InstalledVersion: "1",
    Severity: "CRITICAL",
  };
  for (const field of ["VulnerabilityID", "PkgName", "InstalledVersion"] as const) {
    for (const value of [undefined, null, 1, {}]) {
      assert.equal(criticalVulnerabilityFromUnknown({ ...base, [field]: value }), undefined);
    }
  }
  for (const field of ["FixedVersion", "Title"] as const) {
    for (const value of [1, false, {}]) {
      assert.equal(criticalVulnerabilityFromUnknown({ ...base, [field]: value }), undefined);
    }
  }
});
