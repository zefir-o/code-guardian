import { ResourceSampleImporter } from "../src/resource-sampling.js";
import { BenchmarkStore } from "../src/store.js";

function option(name: string): string | undefined {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
}

const runId = option("run");
const sampleFile = option("sample-file");
const databaseUrl = option("db") ?? process.env.BENCHMARK_DATABASE_URL ?? "file:/bench/data/code-guardian-benchmark.db";
if (runId === undefined || sampleFile === undefined) {
  throw new Error("Usage: benchmark-drain-samples.ts --run <id> --sample-file <jsonl> [--db <sqlite-url>]");
}
const store = new BenchmarkStore(databaseUrl);
try {
  const result = await new ResourceSampleImporter(sampleFile).importNew(store, runId);
  console.log(JSON.stringify(result));
} finally {
  await store.close();
}
