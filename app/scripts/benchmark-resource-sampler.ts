import { appendResourceSample, collectResourceSample } from "../benchmark/resource-sampling.js";
import { parseDuration } from "../benchmark/config.js";

const args = process.argv.slice(2);
function option(name: string): string | undefined {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}
const output = option("output");
const servicePid = Number(option("service-pid") ?? "1");
if (output === undefined || !Number.isInteger(servicePid) || servicePid < 1) {
  throw new Error("Usage: benchmark-resource-sampler.ts --output <jsonl> --service-pid <pid> [--interval 1s]");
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

while (!stopped) {
  try {
    const sample = await collectResourceSample({
      servicePid,
      configuredLimit,
      startedAt,
      ...(process.env.CGROUP_ROOT === undefined ? {} : { cgroupRoot: process.env.CGROUP_ROOT }),
      ...(process.env.PROC_ROOT === undefined ? {} : { procRoot: process.env.PROC_ROOT }),
      ...(process.env.BENCHMARK_CONTAINER_ID === undefined ? {} : { containerId: process.env.BENCHMARK_CONTAINER_ID }),
    });
    await appendResourceSample(output, sample);
  } catch (error) {
    await appendResourceSample(output, {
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
  await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
}
