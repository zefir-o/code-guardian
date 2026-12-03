import assert from "node:assert/strict";
import test from "node:test";

import { CORPUS_CATEGORIES, categoriesForProfile, corpusCaseAt, generateCorpus } from "../../benchmark/corpus.js";

test("benchmark corpus is versioned, seeded, repeatable, and stream-reproducible", () => {
  const options = { seed: 42, count: 2_000, version: "v1" } as const;
  const first = generateCorpus(options);
  const second = generateCorpus(options);
  assert.deepEqual(first, second);
  assert.equal(first.length, 2_000);
  assert.equal(new Set(first.map((testCase) => testCase.id)).size, 2_000);
  assert.deepEqual(first[1_537], corpusCaseAt(options, 1_537));
  assert.notDeepEqual(first[0], generateCorpus({ ...options, seed: 43 })[0]);
  assert.notDeepEqual(first[0], generateCorpus({ ...options, version: "v2" })[0]);
});

test("benchmark default corpus covers every malformed, hostile, and accepted category", () => {
  const corpus = generateCorpus({ seed: 1, count: 2_000, version: "v1" });
  assert.deepEqual(new Set(corpus.map((testCase) => testCase.category)), new Set(CORPUS_CATEGORIES));
  for (const category of CORPUS_CATEGORIES) {
    assert.ok(corpus.filter((testCase) => testCase.category === category).length >= 100, category);
  }
  for (const testCase of corpus) {
    assert.equal(testCase.createsJob, testCase.expectedOutcome !== "http-400-no-job");
    if (testCase.category !== "malformed-json") {
      const body: unknown = JSON.parse(testCase.body);
      assert.equal(typeof body, "object");
    }
    if (testCase.category.startsWith("injection")) {
      assert.equal(typeof JSON.parse(testCase.body).repositoryUrl, "string");
      assert.equal(testCase.createsJob, false);
    }
  }
});

test("validation and default load corpora contain only non-job-creating inputs", () => {
  for (const profile of ["validation", "load"] as const) {
    const corpus = generateCorpus({ seed: 1, count: 100, version: "v1", profile });
    assert.ok(corpus.every((testCase) => !testCase.createsJob));
    assert.equal(categoriesForProfile(profile).includes("github-valid"), false);
  }
  const explicitLoad = generateCorpus({ seed: 1, count: 100, version: "v1", profile: "load", allowRealScans: true });
  assert.ok(explicitLoad.some((testCase) => testCase.createsJob));
  assert.ok(generateCorpus({ seed: 1, count: 20, version: "v1", profile: "real-scan" }).every((testCase) => testCase.createsJob));
});
