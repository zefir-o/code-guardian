import { createReadStream } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

import type { ResourceSampleRecord } from "./resource-sampler.js";
import type { BenchmarkResourceSampleInput, BenchmarkStore } from "./store.js";

export { collectResourceSample, readCgroup } from "./resource-sampler.js";
export type { ResourceSampleOptions, ResourceSampleRecord } from "./resource-sampler.js";

export async function appendResourceSample(path: string, sample: ResourceSampleRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(sample)}\n`, "utf8");
}

export class ResourceSampleImporter {
  private offset = 0;

  public constructor(readonly path: string) {}

  public async importNew(store: BenchmarkStore, runId: string): Promise<{ imported: number; accountingStatus: string }> {
    let stream;
    try {
      stream = createReadStream(this.path, { start: this.offset });
    } catch {
      return this.missing(store, runId);
    }
    const samples: BenchmarkResourceSampleInput[] = [];
    let imported = 0;
    let pendingOffset = this.offset;
    let remainder = Buffer.alloc(0);
    const persistBatch = async (): Promise<void> => {
      await store.recordResourceSamples(runId, samples);
      imported += samples.length;
      samples.length = 0;
      this.offset = pendingOffset;
    };
    try {
      for await (const chunk of stream) {
        remainder = Buffer.concat([remainder, chunk as Buffer]);
        let newline = remainder.indexOf(10);
        while (newline !== -1) {
          const line = remainder.subarray(0, newline);
          remainder = remainder.subarray(newline + 1);
          pendingOffset += line.byteLength + 1;
          if (line.byteLength > 0) samples.push(parseSample(line.toString("utf8")));
          newline = remainder.indexOf(10);
          if (samples.length === 100) await persistBatch();
        }
      }
    } catch (error) {
      if (isMissingFile(error)) return this.missing(store, runId);
      throw error;
    }
    if (samples.length > 0) await persistBatch();
    this.offset = pendingOffset;
    return { imported, accountingStatus: "available" };
  }

  private async missing(store: BenchmarkStore, runId: string): Promise<{ imported: number; accountingStatus: string }> {
    await store.recordResourceSamples(runId, [{
      containerId: `missing:${this.path}`,
      timestamp: new Date(0),
      elapsedMs: 0,
      accountingStatus: "unavailable",
      samplerPresent: false,
      details: { reason: "sampler JSONL is missing or unreadable" },
    }]);
    return { imported: 0, accountingStatus: "unavailable" };
  }
}

function parseSample(line: string): BenchmarkResourceSampleInput {
  const value: unknown = JSON.parse(line);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid resource sample JSON");
  const sample = value as Record<string, unknown>;
  const accountingStatus = sample.accountingStatus;
  if (accountingStatus !== "available" && accountingStatus !== "unavailable" && accountingStatus !== "sampler-failed") {
    throw new Error("Invalid resource sample accounting status");
  }
  return {
    containerId: requiredString(sample.containerId),
    timestamp: validDate(sample.timestamp),
    elapsedMs: requiredNumber(sample.elapsedMs),
    serviceRssBytes: optionalBigInt(sample.serviceRssBytes),
    gitRssBytes: optionalBigInt(sample.gitRssBytes),
    trivyRssBytes: optionalBigInt(sample.trivyRssBytes),
    processCount: optionalNumber(sample.processCount),
    cgroupCurrentBytes: optionalBigInt(sample.cgroupCurrentBytes),
    cgroupPeakBytes: optionalBigInt(sample.cgroupPeakBytes),
    configuredLimit: optionalBigInt(sample.configuredLimit),
    effectiveLimit: optionalBigInt(sample.effectiveLimit),
    accountingStatus,
    details: typeof sample.details === "object" && sample.details !== null && !Array.isArray(sample.details) ? sample.details as Record<string, unknown> : {},
  };
}

function requiredString(value: unknown): string {
  if (typeof value !== "string" || value.length === 0) throw new Error("Invalid resource sample string");
  return value;
}

function validDate(value: unknown): Date {
  const text = requiredString(value);
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw new Error("Invalid resource sample timestamp");
  return date;
}

function requiredNumber(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error("Invalid resource sample number");
  return value;
}

function optionalNumber(value: unknown): number | undefined {
  return value === null || value === undefined ? undefined : requiredNumber(value);
}

function optionalBigInt(value: unknown): bigint | undefined {
  return value === null || value === undefined ? undefined : BigInt(requiredNumber(value));
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
