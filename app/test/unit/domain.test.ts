import assert from "node:assert/strict";
import test from "node:test";

import { criticalVulnerabilityFromUnknown } from "../../src/domain/critical-vulnerability.js";
import { validateGithubRepositoryUrl } from "../../src/domain/repository-url.js";

test("accepts canonical GitHub repository URLs and normalizes them", () => {
  for (const value of [
    "https://github.com/OWASP/NodeGoat",
    "https://github.com/OWASP/NodeGoat/",
    "https://github.com/owasp/node-goat.git",
    "https://github.com:443/OWASP/NodeGoat",
  ]) {
    assert.deepEqual(validateGithubRepositoryUrl(value), {
      repositoryUrl: new URL(value).toString(),
    });
  }
});

test("rejects malformed or unsafe repository URLs", () => {
  const cases: Array<[string, string]> = [
    ["not a URL", "valid URL"],
    ["http://github.com/OWASP/NodeGoat", "must use https"],
    ["https://example.com/OWASP/NodeGoat", "host must be github.com"],
    ["https://user@github.com/OWASP/NodeGoat", "must not contain credentials"],
    ["https://user:pass@github.com/OWASP/NodeGoat", "must not contain credentials"],
    ["https://github.com/OWASP/NodeGoat?ref=main", "query or fragment"],
    ["https://github.com/OWASP/NodeGoat#readme", "query or fragment"],
    ["https://github.com/OWASP", "must have the form"],
    ["https://github.com/OWASP/NodeGoat/issues", "must have the form"],
    ["https://github.com/OWASP/%2E%2E", "must have the form"],
  ];
  for (const [value, message] of cases) {
    const result = validateGithubRepositoryUrl(value);
    assert.ok("error" in result, value);
    assert.match(result.error, new RegExp(message));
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

test("rejects malformed required and optional CRITICAL fields", () => {
  const base = {
    VulnerabilityID: "CVE-1",
    PkgName: "pkg",
    InstalledVersion: "1",
    Severity: "CRITICAL",
  };
  for (const field of ["VulnerabilityID", "PkgName", "InstalledVersion"] as const) {
    for (const value of [undefined, null, 1, {}]) {
      assert.throws(
        () => criticalVulnerabilityFromUnknown({ ...base, [field]: value }),
        /invalid required Trivy fields/,
      );
    }
  }
  for (const field of ["FixedVersion", "Title"] as const) {
    for (const value of [1, false, {}]) {
      assert.throws(
        () => criticalVulnerabilityFromUnknown({ ...base, [field]: value }),
        /invalid required Trivy fields/,
      );
    }
  }
});
