import { createWriteStream } from "node:fs";
import { once } from "node:events";

import { corpusCaseAt, type CorpusCategory } from "../benchmark/corpus.js";
import { BENCHMARK_HELP, BenchmarkConfigError, parseBenchmarkArguments, type CorpusCommand } from "../benchmark/config.js";

async function main(): Promise<void> {
  const command = parseBenchmarkArguments(process.argv.slice(2));
  if (command.operation === "help") {
    console.log(BENCHMARK_HELP);
    return;
  }
  if (command.operation === "corpus") {
    await outputCorpus(command);
    return;
  }
  if (command.operation === "run") {
    const { runBenchmark } = await import("../benchmark/runner.js");
    const result = await runBenchmark(command.config);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.exitCode;
    return;
  }
  if (command.operation === "resume") {
    const { resumeBenchmark } = await import("../benchmark/runner.js");
    const result = await resumeBenchmark(command.runId, command.databaseUrl);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.exitCode;
    return;
  }
  const { executeReportCommand, executeCompareCommand } = await import("../benchmark/report.js");
  if (command.operation === "report") {
    const result = await executeReportCommand(command);
    console.log(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  if (command.operation === "compare") {
    const result = await executeCompareCommand(command);
    console.log(result.output);
    process.exitCode = result.exitCode;
    return;
  }
  throw new BenchmarkConfigError(`Unsupported operation ${command.operation}`);
}

async function outputCorpus(command: CorpusCommand): Promise<void> {
  const counts = new Map<CorpusCategory, number>();
  const stream = command.output === null ? null : createWriteStream(command.output, { encoding: "utf8", flags: "wx" });
  try {
    for (let ordinal = 0; ordinal < command.cases; ordinal += 1) {
      const testCase = corpusCaseAt({ seed: command.seed, count: command.cases, version: command.corpusVersion }, ordinal);
      counts.set(testCase.category, (counts.get(testCase.category) ?? 0) + 1);
      if (stream !== null && !stream.write(`${JSON.stringify(testCase)}\n`)) {
        await once(stream, "drain");
      }
    }
  } finally {
    if (stream !== null) {
      stream.end();
      await once(stream, "close");
    }
  }
  console.log(JSON.stringify({
    corpusVersion: command.corpusVersion,
    seed: command.seed,
    count: command.cases,
    output: command.output,
    categories: Object.fromEntries(counts),
  }, null, 2));
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(error instanceof BenchmarkConfigError ? `${message}\n\n${BENCHMARK_HELP}` : `Benchmark failed: ${message}`);
  process.exitCode = error instanceof BenchmarkConfigError ? 2 : 1;
});
