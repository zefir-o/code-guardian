import { createHash } from "node:crypto";

import type { BenchmarkProfile } from "./config.js";

export const CORPUS_CATEGORIES = [
  "github-valid",
  "github-nonexistent",
  "unsupported-host",
  "unsupported-scheme",
  "credentials",
  "query-fragment",
  "traversal",
  "malformed-url",
  "non-url",
  "missing-field",
  "wrong-type-field",
  "malformed-json",
  "injection-file",
  "injection-path",
  "injection-shell",
] as const;

export type CorpusCategory = (typeof CORPUS_CATEGORIES)[number];
export type ExpectedOutcome = "http-400-no-job" | "accepted-finished" | "accepted-clone-failed";

export interface CorpusCase {
  readonly id: string;
  readonly ordinal: number;
  readonly category: CorpusCategory;
  readonly body: string;
  readonly expectedOutcome: ExpectedOutcome;
  readonly createsJob: boolean;
  readonly repositoryUrl?: string;
}

export interface CorpusOptions {
  readonly seed: number;
  readonly count: number;
  readonly version: string;
  readonly profile?: BenchmarkProfile;
  readonly allowRealScans?: boolean;
}

const NON_JOB_CATEGORIES = CORPUS_CATEGORIES.filter((category) => category !== "github-valid" && category !== "github-nonexistent");
const REAL_SCAN_CATEGORIES: readonly CorpusCategory[] = ["github-valid", "github-nonexistent"];

export function corpusCaseAt(options: CorpusOptions, ordinal: number): CorpusCase {
  if (!Number.isInteger(ordinal) || ordinal < 0) throw new Error("Corpus ordinal must be a nonnegative integer");
  const categories = categoriesForProfile(options.profile ?? "mixed", options.allowRealScans);
  const category = categories[(ordinal + options.seed) % categories.length] ?? categories[0];
  if (category === undefined) throw new Error("Corpus has no categories");
  const hash = createHash("sha256").update(`${options.version}:${options.seed}:${ordinal}`).digest("hex");
  const id = `${options.version}-${options.seed}-${ordinal}-${hash.slice(0, 12)}`;
  const value = Number.parseInt(hash.slice(0, 8), 16);
  const repositoryUrl = `https://github.com/OWASP/NodeGoat${value % 2 === 0 ? "" : ".git"}`;
  const nonexistentUrl = `https://github.com/code-guardian-benchmark/nonexistent-${options.seed}-${ordinal}-${hash.slice(0, 8)}`;
  let body: string;
  let expectedOutcome: ExpectedOutcome = "http-400-no-job";
  let createsJob = false;

  switch (category) {
    case "github-valid":
      body = JSON.stringify({ repositoryUrl });
      expectedOutcome = "accepted-finished";
      createsJob = true;
      break;
    case "github-nonexistent":
      body = JSON.stringify({ repositoryUrl: nonexistentUrl });
      expectedOutcome = "accepted-clone-failed";
      createsJob = true;
      break;
    case "unsupported-host":
      body = JSON.stringify({ repositoryUrl: `https://example.invalid/org/repo-${value}` });
      break;
    case "unsupported-scheme":
      body = JSON.stringify({ repositoryUrl: `ssh://git@github.com/OWASP/NodeGoat` });
      break;
    case "credentials":
      body = JSON.stringify({ repositoryUrl: `https://inert-user:inert-password@github.com/OWASP/NodeGoat` });
      break;
    case "query-fragment":
      body = JSON.stringify({ repositoryUrl: `https://github.com/OWASP/NodeGoat?benchmark=${value}#inert` });
      break;
    case "traversal":
      body = JSON.stringify({ repositoryUrl: `https://github.com/OWASP/NodeGoat/../..` });
      break;
    case "malformed-url":
      body = JSON.stringify({ repositoryUrl: `https://github.com/%${hash.slice(0, 6)}` });
      break;
    case "non-url":
      body = JSON.stringify({ repositoryUrl: `not a url ${value}` });
      break;
    case "missing-field":
      body = JSON.stringify({ otherField: value });
      break;
    case "wrong-type-field":
      body = JSON.stringify({ repositoryUrl: { ordinal, value } });
      break;
    case "malformed-json":
      body = `{"repositoryUrl":${hash.slice(0, 12)}`;
      break;
    case "injection-file":
      body = JSON.stringify({ repositoryUrl: `file:///tmp/code-guardian-inert-${hash.slice(0, 8)}` });
      break;
    case "injection-path":
      body = JSON.stringify({ repositoryUrl: ordinal % 2 === 0 ? `../../tmp/inert-${value}` : `C:\\tmp\\inert-${value}` });
      break;
    case "injection-shell":
      body = JSON.stringify({ repositoryUrl: injectionPayload(value, ordinal) });
      break;
  }
  return { id, ordinal, category, body, expectedOutcome, createsJob, ...(category === "github-valid" ? { repositoryUrl } : category === "github-nonexistent" ? { repositoryUrl: nonexistentUrl } : {}) };
}

export function generateCorpus(options: CorpusOptions): CorpusCase[] {
  if (!Number.isInteger(options.count) || options.count < 1 || options.count > 1_000_000) {
    throw new Error("Corpus count must be between 1 and 1000000");
  }
  if (!Number.isSafeInteger(options.seed) || options.seed < 0) {
    throw new Error("Corpus seed must be a nonnegative safe integer");
  }
  if (options.version.length === 0) throw new Error("Corpus version is required");
  return Array.from({ length: options.count }, (_, ordinal) => corpusCaseAt(options, ordinal));
}

export function categoriesForProfile(profile: BenchmarkProfile, allowRealScans = profile === "mixed" || profile === "real-scan" || profile === "soak"): readonly CorpusCategory[] {
  if (profile === "validation" || ((profile === "load" || profile === "soak") && !allowRealScans)) return NON_JOB_CATEGORIES;
  if (profile === "real-scan") return REAL_SCAN_CATEGORIES;
  return CORPUS_CATEGORIES;
}

export function skippedRealScanResult(testCase: CorpusCase): { readonly correct: true; readonly skipReason: "skipped-real-scan-limit" } {
  if (!testCase.createsJob) throw new Error("Only job-creating cases can consume the real-scan allowance");
  return { correct: true, skipReason: "skipped-real-scan-limit" };
}

function injectionPayload(value: number, ordinal: number): string {
  const payloads = [
    `https://github.com/OWASP/NodeGoat/inert;touch-${value}`,
    `https://github.com/OWASP/NodeGoat/$(inert-${value})`,
    `https://github.com/OWASP/NodeGoat/\`inert-${value}\``,
    `'\"inert-${value}`,
    `https://github.com/OWASP/NodeGoat/\u0000${ordinal}`,
    `&& inert-${value}`,
  ];
  return payloads[ordinal % payloads.length] ?? payloads[0] ?? "inert";
}
