import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { StreamJsonReportReader } from "../../src/infrastructure/report/stream-json-report-reader.js";
import { temporaryDirectory } from "../helpers/temporary-directory.js";

async function collect(values: AsyncIterable<unknown>): Promise<unknown[]> {
  const result: unknown[] = [];
  for await (const value of values) result.push(value);
  return result;
}

async function report(t: test.TestContext, value: unknown): Promise<string> {
  const directory = await temporaryDirectory(t, "code-guardian-reader-test-");
  const path = join(directory, "report.json");
  await writeFile(path, JSON.stringify(value));
  return path;
}

test("reads vulnerabilities from every result in order", async (t) => {
  const path = await report(t, {
    Results: [
      { Vulnerabilities: [{ VulnerabilityID: "one" }, { VulnerabilityID: "two" }] },
      { Vulnerabilities: [{ VulnerabilityID: "three" }] },
    ],
  });
  assert.deepEqual(
    await collect(new StreamJsonReportReader().readVulnerabilities(path)),
    [{ VulnerabilityID: "one" }, { VulnerabilityID: "two" }, { VulnerabilityID: "three" }],
  );
});

test("emits a giant vulnerability and its successor intact and in order", async (t) => {
  const giantDescription = `BEGIN:${"x".repeat(128 * 1024)}:END`;
  const following = { VulnerabilityID: "following", Title: "normal element" };
  const path = await report(t, {
    Results: [{
      Vulnerabilities: [
        { VulnerabilityID: "giant", Description: giantDescription },
        following,
      ],
    }],
  });

  const values = await collect(new StreamJsonReportReader().readVulnerabilities(path));
  assert.equal(values.length, 2);
  const giant = values[0];
  assert.ok(typeof giant === "object" && giant !== null);
  assert.ok("VulnerabilityID" in giant && giant.VulnerabilityID === "giant");
  assert.ok("Description" in giant && typeof giant.Description === "string");
  assert.equal(giant.Description.length, giantDescription.length);
  assert.ok(giant.Description.startsWith("BEGIN:"));
  assert.ok(giant.Description.endsWith(":END"));
  assert.equal(giant.Description, giantDescription);
  assert.deepEqual(values[1], following);
});

test("ignores empty, missing, nested, and unrelated arrays", async (t) => {
  const path = await report(t, {
    Results: [
      {},
      { Vulnerabilities: [] },
      { Vulnerabilities: null },
      { Other: [{ VulnerabilityID: "unrelated" }] },
      {
        Vulnerabilities: [
          { VulnerabilityID: "kept", Nested: [{ VulnerabilityID: "nested" }] },
          "text",
          42,
          null,
          true,
          ["array-value"],
        ],
      },
    ],
    Unrelated: [{ Vulnerabilities: [{ VulnerabilityID: "outside-results" }] }],
  });
  assert.deepEqual(await collect(new StreamJsonReportReader().readVulnerabilities(path)), [
    { VulnerabilityID: "kept", Nested: [{ VulnerabilityID: "nested" }] },
    "text",
    42,
    null,
    true,
    ["array-value"],
  ]);
});

test("handles a root without Results and an empty Results array", async (t) => {
  for (const value of [{}, { Results: [] }, { Results: [{ Vulnerabilities: [] }] }]) {
    const path = await report(t, value);
    assert.deepEqual(await collect(new StreamJsonReportReader().readVulnerabilities(path)), []);
  }
});

test("rejects malformed JSON", async (t) => {
  const directory = await temporaryDirectory(t, "code-guardian-reader-test-");
  const path = join(directory, "malformed.json");
  await writeFile(path, '{"Results":[{"Vulnerabilities":[}]}');
  await assert.rejects(collect(new StreamJsonReportReader().readVulnerabilities(path)));
});

test("rejects a missing report file", async (t) => {
  const directory = await temporaryDirectory(t, "code-guardian-reader-test-");
  await assert.rejects(
    collect(new StreamJsonReportReader().readVulnerabilities(join(directory, "missing.json"))),
    { code: "ENOENT" },
  );
});

test("cleans up streams when the consumer terminates early", async (t) => {
  const path = await report(t, {
    Results: [{ Vulnerabilities: Array.from({ length: 100 }, (_, id) => ({ id })) }],
  });
  const received: unknown[] = [];
  for await (const value of new StreamJsonReportReader().readVulnerabilities(path)) {
    received.push(value);
    break;
  }
  assert.deepEqual(received, [{ id: 0 }]);
});
