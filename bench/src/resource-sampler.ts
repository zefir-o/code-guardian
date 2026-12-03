import { once } from "node:events";
import { readFile, readdir } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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

export async function runResourceSampler(args: readonly string[] = process.argv.slice(2)): Promise<void> {
  function option(name: string): string | undefined {
    const index = args.indexOf(`--${name}`);
    return index === -1 ? undefined : args[index + 1];
  }
  const servicePid = Number(option("service-pid") ?? "1");
  const runOnce = args.includes("--once");
  if (!Number.isInteger(servicePid) || servicePid < 1) {
    throw new Error("Usage: benchmark-resource-sampler --service-pid <pid> [--interval 1s] [--once]");
  }
  const intervalMs = parseDuration(option("interval") ?? "1s");
  const configured = process.env.BENCHMARK_CONFIGURED_MEMORY_BYTES;
  const configuredLimit = configured === undefined ? undefined : Number(configured);
  if (configuredLimit !== undefined && (!Number.isSafeInteger(configuredLimit) || configuredLimit < 1)) {
    throw new Error("BENCHMARK_CONFIGURED_MEMORY_BYTES must be a positive safe integer");
  }
  const startedAt = Date.now();
  let stopped = false;
  const stop = () => { stopped = true; };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    do {
      try {
        const sample = await collectResourceSample({
          servicePid,
          configuredLimit,
          startedAt,
          ...(process.env.CGROUP_ROOT === undefined ? {} : { cgroupRoot: process.env.CGROUP_ROOT }),
          ...(process.env.PROC_ROOT === undefined ? {} : { procRoot: process.env.PROC_ROOT }),
          ...(process.env.BENCHMARK_CONTAINER_ID === undefined ? {} : { containerId: process.env.BENCHMARK_CONTAINER_ID }),
        });
        await writeSample(sample);
      } catch (error) {
        await writeSample({
          containerId: process.env.BENCHMARK_CONTAINER_ID ?? "unknown",
          timestamp: new Date().toISOString(),
          elapsedMs: Date.now() - startedAt,
          serviceRssBytes: null,
          gitRssBytes: null,
          trivyRssBytes: null,
          processCount: null,
          cgroupCurrentBytes: null,
          cgroupPeakBytes: null,
          configuredLimit: configuredLimit ?? null,
          effectiveLimit: null,
          accountingStatus: "sampler-failed",
          details: { error: error instanceof Error ? error.message : String(error) },
        });
        process.exitCode = 1;
        break;
      }
      if (!runOnce && !stopped) await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
    } while (!stopped && !runOnce);
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
  }
}

async function writeSample(sample: ResourceSampleRecord): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(sample)}\n`)) {
    await once(process.stdout, "drain");
  }
}

function parseDuration(value: string): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value);
  if (match === null) throw new Error(`Invalid sampler interval '${value}'`);
  const amount = Number(match[1]);
  const multiplier = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
  const parsed = amount * multiplier;
  if (!Number.isSafeInteger(parsed) || parsed < 100) throw new Error("Sampler interval must be at least 100ms");
  return parsed;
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

const invokedPath = process.argv[1];
if (process.env.BENCHMARK_RESOURCE_SAMPLER_STDIN === "1" || (invokedPath !== undefined && import.meta.url === pathToFileURL(invokedPath).href)) {
  await runResourceSampler();
}
