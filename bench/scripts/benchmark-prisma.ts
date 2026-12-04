import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

import { resolveBenchmarkDatabaseUrl } from "../src/database-url.js";
import { preflightBenchmarkStorage } from "../src/storage.js";

const databaseUrl = resolveBenchmarkDatabaseUrl(process.env.BENCHMARK_DATABASE_URL ?? "file:./data/code-guardian-benchmark.db");
if (process.argv[2] === "migrate") {
  const maximum = Number(process.env.BENCHMARK_MAX_DATABASE_BYTES ?? "1073741824");
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error("BENCHMARK_MAX_DATABASE_BYTES must be a positive safe integer");
  await preflightBenchmarkStorage(databaseUrl, maximum);
}
const result = spawnSync(process.execPath, [resolve("node_modules/prisma/build/index.js"), ...process.argv.slice(2)], {
  cwd: process.cwd(),
  env: { ...process.env, BENCHMARK_DATABASE_URL: databaseUrl },
  stdio: "inherit",
});
if (result.error !== undefined) {
  throw result.error;
}
process.exitCode = result.status ?? 1;
