import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import { StreamJsonReportReader } from "../../../app/dist/infrastructure/report/stream-json-report-reader.js";
import { temporaryDirectory } from "../helpers/temporary-directory.js";

async function collect(values: AsyncIterable<unknown>): Promise<unknown[]> {
  const result: unknown[] = [];
  for await (const value of values) result.push(value);
  return result;
}

async function rawReport(t: test.TestContext, contents: string): Promise<string> {
  const directory = await temporaryDirectory(t, "code-guardian-reader-test-");
  const path = join(directory, "report.json");
  await writeFile(path, contents);
  return path;
}

async function report(t: test.TestContext, value: unknown): Promise<string> {
  return rawReport(t, JSON.stringify(value));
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

test("accepts the exact raw byte limit across one-byte chunks, escapes, and nested containers", async (t) => {
  const vulnerability = {
    VulnerabilityID: "boundary-☃",
    Description: "quote: \", slash: \\, newline: \n, unicode: \u263a",
    Nested: [{ text: "braces ] } and ,", values: [1, true, null] }],
  };
  const encodedBytes = Buffer.byteLength(JSON.stringify(vulnerability));
  const path = await report(t, { Results: [{ Vulnerabilities: [vulnerability] }] });

  assert.deepEqual(
    await collect(new StreamJsonReportReader(encodedBytes, 1).readVulnerabilities(path)),
    [vulnerability],
  );
  await assert.rejects(
    collect(new StreamJsonReportReader(encodedBytes - 1, 1).readVulnerabilities(path)),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "VulnerabilityByteLimitError");
      assert.match(error.message, /Results\.0\.Vulnerabilities\.0/);
      assert.match(error.message, new RegExp(`raw byte limit of ${encodedBytes - 1} bytes`));
      return true;
    },
  );
});

test("rejects an oversized single string without emitting it or later findings", async (t) => {
  const first = { VulnerabilityID: "first" };
  const oversized = { VulnerabilityID: "oversized", Description: "x".repeat(1024 ** 2 + 1) };
  const following = { VulnerabilityID: "following" };
  const path = await report(t, {
    Results: [
      { Vulnerabilities: [first] },
      { Vulnerabilities: [oversized, following] },
    ],
  });
  const received: unknown[] = [];

  await assert.rejects(
    (async () => {
      for await (const value of new StreamJsonReportReader().readVulnerabilities(path)) received.push(value);
    })(),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "VulnerabilityByteLimitError");
      assert.match(error.message, /Results\.1\.Vulnerabilities\.0/);
      assert.match(error.message, /raw byte limit of 1048576 bytes/);
      return true;
    },
  );
  assert.deepEqual(received, [first]);
});

test("rejects oversized packed strings, keys, and numbers outside vulnerabilities", async (t) => {
  const reports = [
    `{"Results":[{"IgnoredPayload":"${"x".repeat(65)}"}]}`,
    `{"${"k".repeat(65)}":"ignored"}`,
    `{"IgnoredNumber":${"1".repeat(65)}}`,
  ];
  for (const contents of reports) {
    const path = await rawReport(t, contents);
    await assert.rejects(
      collect(new StreamJsonReportReader(64, 8).readVulnerabilities(path)),
      /JSON packed value exceeds the raw byte limit of 64 bytes/,
    );
  }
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

test("accepts the configured container depth and rejects deeper JSON before materialization", async (t) => {
  const atLimit = `${"[".repeat(100)}0${"]".repeat(100)}`;
  const overLimit = `${"[".repeat(101)}0${"]".repeat(101)}`;
  const acceptedPath = await rawReport(t, atLimit);
  const rejectedPath = await rawReport(t, overLimit);
  const reader = new StreamJsonReportReader(1024, 8, 100);

  assert.deepEqual(await collect(reader.readVulnerabilities(acceptedPath)), []);
  await assert.rejects(
    collect(reader.readVulnerabilities(rejectedPath)),
    /JSON container depth exceeds the limit of 100/,
  );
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

test("aborts the parser and tears down all report streams", async (t) => {
  const path = await report(t, {
    Results: [{ Vulnerabilities: Array.from({ length: 100 }, (_, id) => ({ id })) }],
  });
  const controller = new AbortController();
  const received: unknown[] = [];

  await assert.rejects(
    (async () => {
      for await (const value of new StreamJsonReportReader().readVulnerabilities(path, controller.signal)) {
        received.push(value);
        controller.abort();
      }
    })(),
    { name: "AbortError" },
  );
  assert.deepEqual(received, [{ id: 0 }]);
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
