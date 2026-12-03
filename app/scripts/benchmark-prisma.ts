import { spawnSync } from "node:child_process";
import { copyFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";

import { resolveBenchmarkDatabaseUrl } from "../benchmark/database-url.js";
import { preflightBenchmarkStorage } from "../benchmark/storage.js";

const databaseUrl = resolveBenchmarkDatabaseUrl(process.env.BENCHMARK_DATABASE_URL ?? "file:../data/code-guardian-benchmark.db");
if (process.argv[2] === "migrate") {
  const maximum = Number(process.env.BENCHMARK_MAX_DATABASE_BYTES ?? "1073741824");
  if (!Number.isSafeInteger(maximum) || maximum < 1) throw new Error("BENCHMARK_MAX_DATABASE_BYTES must be a positive safe integer");
  await preflightBenchmarkStorage(databaseUrl, maximum);
}
const result = spawnSync(process.execPath, [resolve("node_modules/prisma/build/index.js"), ...process.argv.slice(2), "--schema", "benchmark/prisma/schema.prisma"], {
  cwd: process.cwd(),
  env: { ...process.env, BENCHMARK_DATABASE_URL: databaseUrl },
  stdio: "inherit",
});
if (result.error !== undefined) {
  throw result.error;
}
if (result.status === 0 && process.argv[2] === "generate") {
  const source = resolve("node_modules/@prisma/client/runtime");
  const target = resolve("benchmark/generated/prisma/runtime");
  const maps = (await readdir(source)).filter((file) => file.endsWith(".map"));
  await Promise.all(maps.map((map) => copyFile(join(source, map), join(target, map))));
}
process.exitCode = result.status ?? 1;
