import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { hostname } from "node:os";

import type { BenchmarkResourceSampleInput, BenchmarkStore } from "./store.js";

export interface ResourceSampleRecord {
  readonly containerId: string;
  readonly timestamp: string;
  readonly elapsedMs: number;
  readonly serviceRssBytes: number | null;
  readonly gitRssBytes: number | null;
  readonly trivyRssBytes: number | null;
  readonly processCount: number | null;
  readonly cgroupCurrentBytes: number | null;
  readonly cgroupPeakBytes: number | null;
  readonly configuredLimit: number | null;
  readonly effectiveLimit: number | null;
  readonly accountingStatus: "available" | "unavailable" | "sampler-failed";
  readonly details: Readonly<Record<string, unknown>>;
}

export interface ResourceSampleOptions {
  readonly procRoot?: string;
  readonly cgroupRoot?: string;
  readonly servicePid: number;
  readonly configuredLimit?: number;
  readonly containerId?: string;
  readonly startedAt: number;
  readonly now?: Date;
}

export async function collectResourceSample(options: ResourceSampleOptions): Promise<ResourceSampleRecord> {
  const cgroup = await readCgroup(options.cgroupRoot ?? "/sys/fs/cgroup", options.configuredLimit);
  const processes = await readProcesses(options.procRoot ?? "/proc", options.servicePid);
  const now = options.now ?? new Date();
  return {
    containerId: options.containerId ?? hostname(),
    timestamp: now.toISOString(),
    elapsedMs: now.getTime() - options.startedAt,
    ...processes,
    ...cgroup,
  };
}

export async function appendResourceSample(path: string, sample: ResourceSampleRecord): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(sample)}\n`, "utf8");
}

export async function readCgroup(root: string, configuredLimit?: number): Promise<Pick<ResourceSampleRecord,
  "cgroupCurrentBytes" | "cgroupPeakBytes" | "configuredLimit" | "effectiveLimit" | "accountingStatus" | "details">> {
  try {
    if (await readable(join(root, "memory.max"))) {
      const [current, peak, limit] = await Promise.all([
        readNumber(join(root, "memory.current")),
        readNumber(join(root, "memory.peak")),
        readNumber(join(root, "memory.max")),
      ]);
      return cgroupValues(current, peak, limit, configuredLimit, 2);
    }
    if (await readable(join(root, "memory.limit_in_bytes"))) {
      const [current, peak, limit] = await Promise.all([
        readNumber(join(root, "memory.usage_in_bytes")),
        readNumber(join(root, "memory.max_usage_in_bytes")),
        readNumber(join(root, "memory.limit_in_bytes")),
      ]);
      return cgroupValues(current, peak, limit, configuredLimit, 1);
    }
    return unavailableCgroup(configuredLimit, `no supported cgroup memory files at ${root}`);
  } catch (error) {
    return unavailableCgroup(configuredLimit, error instanceof Error ? error.message : String(error));
  }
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
    let remainder = Buffer.alloc(0);
    try {
      for await (const chunk of stream) {
        remainder = Buffer.concat([remainder, chunk as Buffer]);
        let newline = remainder.indexOf(10);
        while (newline !== -1) {
          const line = remainder.subarray(0, newline);
          remainder = remainder.subarray(newline + 1);
          this.offset += line.byteLength + 1;
          if (line.byteLength > 0) {
            samples.push(parseSample(line.toString("utf8")));
            imported += 1;
          }
          newline = remainder.indexOf(10);
          if (samples.length >= 100) {
            await store.recordResourceSamples(runId, samples.splice(0, samples.length));
          }
        }
      }
    } catch (error) {
      if (isMissingFile(error)) return this.missing(store, runId);
      throw error;
    }
    if (samples.length > 0) await store.recordResourceSamples(runId, samples);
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

async function readProcesses(root: string, servicePid: number): Promise<Pick<ResourceSampleRecord, "serviceRssBytes" | "gitRssBytes" | "trivyRssBytes" | "processCount">> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    let serviceRssBytes: number | null = null;
    let gitRssBytes = 0;
    let trivyRssBytes = 0;
    let processCount = 0;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry.name)) continue;
      const pid = Number(entry.name);
      const processRoot = join(root, entry.name);
      const rss = await readRss(join(processRoot, "status"));
      if (pid === servicePid) {
        serviceRssBytes = rss;
        processCount += 1;
        continue;
      }
      let command: string;
      try {
        command = (await readFile(join(processRoot, "comm"), "utf8")).trim();
      } catch {
        continue;
      }
      if (command === "git") {
        gitRssBytes += rss ?? 0;
        processCount += 1;
      } else if (command === "trivy") {
        trivyRssBytes += rss ?? 0;
        processCount += 1;
      }
    }
    return { serviceRssBytes, gitRssBytes, trivyRssBytes, processCount };
  } catch {
    return { serviceRssBytes: null, gitRssBytes: null, trivyRssBytes: null, processCount: null };
  }
}

async function readRss(path: string): Promise<number | null> {
  try {
    const status = await readFile(path, "utf8");
    const match = /^VmRSS:\s+(\d+)\s+kB$/m.exec(status);
    return match === null ? null : Number(match[1]) * 1_024;
  } catch {
    return null;
  }
}

async function readNumber(path: string): Promise<number | null> {
  const value = (await readFile(path, "utf8")).trim();
  if (value === "max") return null;
  if (!/^\d+$/.test(value)) throw new Error(`Non-numeric cgroup value in ${path}`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`Unsafe cgroup value in ${path}`);
  return parsed;
}

async function readable(path: string): Promise<boolean> {
  try {
    await readFile(path, "utf8");
    return true;
  } catch {
    return false;
  }
}

function cgroupValues(current: number | null, peak: number | null, effectiveLimit: number | null, configuredLimit: number | undefined, version: number) {
  const available = current !== null && peak !== null;
  return {
    cgroupCurrentBytes: current,
    cgroupPeakBytes: peak,
    configuredLimit: configuredLimit ?? null,
    effectiveLimit,
    accountingStatus: available ? "available" as const : "unavailable" as const,
    details: available ? { cgroupVersion: version } : { cgroupVersion: version, reason: "current or peak accounting is unavailable" },
  };
}

function unavailableCgroup(configuredLimit: number | undefined, reason: string) {
  return {
    cgroupCurrentBytes: null,
    cgroupPeakBytes: null,
    configuredLimit: configuredLimit ?? null,
    effectiveLimit: null,
    accountingStatus: "unavailable" as const,
    details: { reason },
  };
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
