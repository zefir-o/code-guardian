import { randomUUID } from "node:crypto";

import { RealScanAllowance, skippedCaseResult } from "./allowance.js";
import type { BenchmarkRunConfig } from "./config.js";
import { corpusCaseAt, type CorpusCase } from "./corpus.js";
import { evaluateBudgets, RunMetrics, type RunMetricsSnapshot } from "./metrics.js";
import { executeBenchmarkCase } from "./outcome.js";
import { ResourceSampleImporter } from "./resource-sampling.js";
import { BoundedScheduler, SchedulerStopError, systemClock, type BenchmarkClock, type SchedulerStopReason } from "./scheduler.js";
import { BenchmarkStore, type BenchmarkCaseResult, type BenchmarkEnvironment, type BenchmarkRunState } from "./store.js";
import { isBenchmarkStorageError, preflightBenchmarkStorage } from "./storage.js";
import { HttpBenchmarkTransport, type BenchmarkTransport } from "./transport.js";

export interface BenchmarkExecutionResult {
  readonly runId: string;
  readonly state: BenchmarkRunState;
  readonly exitCode: number;
  readonly summary?: Readonly<Record<string, unknown>>;
}

export interface BenchmarkDependencies {
  readonly store?: BenchmarkStore;
  readonly transport?: BenchmarkTransport;
  readonly clock?: BenchmarkClock;
  readonly environment?: BenchmarkEnvironment;
  readonly signal?: AbortSignal;
  readonly runId?: string;
  readonly fatalCondition?: () => Promise<string | null>;
  readonly storagePreflight?: typeof preflightBenchmarkStorage;
}

export async function runBenchmark(config: BenchmarkRunConfig, dependencies: BenchmarkDependencies = {}): Promise<BenchmarkExecutionResult> {
  const store = dependencies.store ?? new BenchmarkStore(config.databaseUrl);
  const ownStore = dependencies.store === undefined;
  const runId = dependencies.runId ?? randomUUID();
  const environment = dependencies.environment ?? defaultEnvironment(config.sampleFile);
  let created = false;
  try {
    await (dependencies.storagePreflight ?? preflightBenchmarkStorage)(config.databaseUrl, config.maxDatabaseBytes);
    await store.createRun(runId, config, environment);
    created = true;
    return await execute(config, store, runId, 0, 0, undefined, dependencies);
  } catch (error) {
    if (created) return failRun(store, runId, error);
    const message = error instanceof Error ? error.message : String(error);
    return { runId, state: "Failed", exitCode: 1, summary: { failureClass: isBenchmarkStorageError(error) ? "storage-limit" : "harness-error", error: message } };
  } finally {
    if (ownStore) await store.close();
  }
}

export async function resumeBenchmark(runId: string, databaseUrl: string, dependencies: BenchmarkDependencies = {}): Promise<BenchmarkExecutionResult> {
  const store = dependencies.store ?? new BenchmarkStore(databaseUrl);
  const ownStore = dependencies.store === undefined;
  let resumed = false;
  try {
    const run = await store.getRun(runId);
    if (run === null) throw new Error(`Benchmark run '${runId}' does not exist`);
    if (run.state !== "Interrupted") throw new Error("Only an Interrupted benchmark run can be resumed");
    const original = JSON.parse(run.configJson) as BenchmarkRunConfig;
    if (original.profile === "soak") throw new Error("Soak runs are duration-bounded and cannot be resumed as fixed-count runs");
    if (run.nextOrdinal >= original.cases) throw new Error("Interrupted run has no remaining fixed-count cases");
    const config = { ...original, databaseUrl };
    const granted = await store.countConsumedRealScans(runId);
    const previous = Object.keys(parseAggregate(run.aggregateJson)).length === 0 ? undefined : parseAggregate(run.aggregateJson) as Partial<RunMetricsSnapshot>;
    await (dependencies.storagePreflight ?? preflightBenchmarkStorage)(databaseUrl, original.maxDatabaseBytes);
    await store.markResumed(runId);
    resumed = true;
    return await execute(config, store, runId, run.nextOrdinal, granted, previous, dependencies);
  } catch (error) {
    if (resumed) return failRun(store, runId, error);
    const message = error instanceof Error ? error.message : String(error);
    return { runId, state: "Failed", exitCode: 1, summary: { failureClass: isBenchmarkStorageError(error) ? "storage-limit" : "harness-error", error: message } };
  } finally {
    if (ownStore) await store.close();
  }
}

async function execute(
  config: BenchmarkRunConfig,
  store: BenchmarkStore,
  runId: string,
  initialOrdinal: number,
  initiallyGranted: number,
  previousMetrics: Partial<RunMetricsSnapshot> | undefined,
  dependencies: BenchmarkDependencies,
): Promise<BenchmarkExecutionResult> {
  const clock = dependencies.clock ?? systemClock;
  const transport = dependencies.transport ?? new HttpBenchmarkTransport(config.target, process.env.BENCHMARK_API_TOKEN);
  const allowance = new RealScanAllowance(config.realScans, initiallyGranted);
  const metrics = new RunMetrics(previousMetrics);
  const importer = config.sampleFile === null ? null : new ResourceSampleImporter(config.sampleFile);
  const startedAt = clock.now();
  const deadline = startedAt + config.maxDurationMs;
  const signalController = new AbortController();
  const externalSignal = dependencies.signal;
  const stopFromSignal = () => signalController.abort();
  if (externalSignal?.aborted) signalController.abort();
  externalSignal?.addEventListener("abort", stopFromSignal, { once: true });
  const usingProcessSignals = externalSignal === undefined;
  if (usingProcessSignals) {
    process.once("SIGINT", stopFromSignal);
    process.once("SIGTERM", stopFromSignal);
  }
  const fatalCondition = dependencies.fatalCondition ?? (async () => targetFatal(transport));
  let stopReason: SchedulerStopReason | null = null;
  let executionError: Error | null = null;
  let globalOrdinal = initialOrdinal;
  let cycle = 0;

  try {
    do {
      const soak = config.profile === "soak";
      const cycleBase = globalOrdinal;
      if (soak && cycle > 0) await store.addRequested(runId, config.cases);
      const scheduler = new BoundedScheduler<CorpusCase, BenchmarkCaseResult>({
        total: soak ? config.cases : config.cases,
        startOrdinal: soak ? 0 : globalOrdinal,
        concurrency: config.concurrency,
        scanConcurrency: config.scanConcurrency,
        requestsPerSecond: config.requestsPerSecond,
        maxDurationMs: Math.max(1, deadline - clock.now()),
        batchSize: config.batchSize,
        clock,
        signal: signalController.signal,
        caseAt: async (localOrdinal) => {
          const base = corpusCaseAt({
            seed: config.seed,
            count: config.cases,
            version: config.corpusVersion,
            profile: config.profile,
            allowRealScans: config.realScans > 0,
          }, soak ? localOrdinal : localOrdinal);
          const ordinal = soak ? cycleBase + localOrdinal : base.ordinal;
          const testCase = soak ? { ...base, id: `${base.id}:cycle-${cycle}`, ordinal } : base;
          return await store.hasCase(runId, testCase.id) ? undefined : testCase;
        },
        execute: async (testCase, _localOrdinal, context) => {
          if (allowance.evaluate(testCase) === "skipped-real-scan-limit") {
            return { ...skippedCaseResult(testCase), ordinal: testCase.ordinal };
          }
          const result = await executeBenchmarkCase(testCase, transport, config, context);
          return { ...result, ordinal: testCase.ordinal };
        },
        writeBatch: async (results, nextOrdinal) => {
          globalOrdinal = soak ? cycleBase + nextOrdinal : nextOrdinal;
          try {
            await store.appendCases(runId, results, { nextOrdinal: globalOrdinal, ...(soak ? { cycle } : {}) });
            for (const result of results) metrics.record(result);
            await importer?.importNew(store, runId);
          } catch (error) {
            if (isBenchmarkStorageError(error)) throw new SchedulerStopError("storage-limit");
            throw error;
          }
          if (await store.databaseBytes() > config.maxDatabaseBytes) throw new SchedulerStopError("storage-limit");
          const fatal = await fatalCondition();
          if (fatal !== null) {
            executionError = new Error(fatal);
            throw new SchedulerStopError("target-fatal");
          }
        },
      });
      const scheduled = await scheduler.run();
      globalOrdinal = soak ? cycleBase + scheduled.nextOrdinal : scheduled.nextOrdinal;
      stopReason = scheduled.stopReason;
      executionError = executionError ?? scheduled.error;
      if (!soak || stopReason !== null || scheduled.nextOrdinal < config.cases) break;
      await store.recordCycle(runId, {
        cycle,
        summary: metrics.snapshot(globalOrdinal, clock.now() - startedAt, await store.databaseBytes()),
        startedAt: new Date(),
        finishedAt: new Date(),
      });
      cycle += 1;
    } while (clock.now() < deadline && signalController.signal.aborted === false);
  } finally {
    externalSignal?.removeEventListener("abort", stopFromSignal);
    process.removeListener("SIGINT", stopFromSignal);
    process.removeListener("SIGTERM", stopFromSignal);
  }

  await importer?.importNew(store, runId);
  const databaseBytes = await store.databaseBytes();
  const memory = await store.resourceEvidence(runId);
  const requested = config.profile === "soak" ? globalOrdinal : config.cases;
  const snapshot = metrics.snapshot(requested, clock.now() - startedAt, databaseBytes);
  const budgets = evaluateBudgets(snapshot, config);
  const executionState = finalState(config, scheduledCompletion(config, globalOrdinal), stopReason, snapshot, executionError);
  const state: Exclude<BenchmarkRunState, "Running"> = executionState === "Completed" && memory.verdict === "limit-exceeded" ? "CompletedWithFailures" : executionState;
  const terminalError = executionError?.message ?? (stopReason === null || state === "Completed" || state === "CompletedWithFailures" ? undefined : stopReason);
  const summary = {
    ...snapshot,
    state,
    stopReason,
    budgets,
    profile: config.profile,
    seed: config.seed,
    corpusVersion: config.corpusVersion,
    cycles: cycle,
    environment: dependencies.environment ?? defaultEnvironment(config.sampleFile),
    memory,
  };
  await store.finishRun(runId, state, summary, terminalError);
  return {
    runId,
    state,
    exitCode: state === "Completed" && budgets.passed ? 0 : state === "CompletedWithFailures" || !budgets.passed ? 1 : state === "Interrupted" ? 2 : 1,
    summary,
  };
}

function scheduledCompletion(config: BenchmarkRunConfig, nextOrdinal: number): boolean {
  return config.profile === "soak" || nextOrdinal >= config.cases;
}

function finalState(
  config: BenchmarkRunConfig,
  complete: boolean,
  stopReason: SchedulerStopReason | null,
  metrics: RunMetricsSnapshot,
  error: Error | null,
): Exclude<BenchmarkRunState, "Running"> {
  if (stopReason === "target-fatal" || stopReason === "harness-error") return "Failed";
  if (stopReason === "signal" || stopReason === "storage-limit" || (stopReason === "duration" && config.profile !== "soak")) return "Interrupted";
  if (error !== null && !complete) return "Failed";
  return metrics.unexpectedFailures > 0 ? "CompletedWithFailures" : "Completed";
}

async function failRun(store: BenchmarkStore, runId: string, error: unknown): Promise<BenchmarkExecutionResult> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    if (await store.getRun(runId) !== null) {
      await store.finishRun(runId, "Failed", { failureClass: "harness-error" }, message);
    }
  } catch {
    // The original harness error is more actionable than a secondary finalization error.
  }
  return { runId, state: "Failed", exitCode: 1, summary: { failureClass: "harness-error", error: message } };
}

async function targetFatal(transport: BenchmarkTransport): Promise<string | null> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2_000);
    const health = await transport.health(controller.signal).finally(() => clearTimeout(timer));
    return health.status === 200 ? null : `Target health returned HTTP ${health.status}`;
  } catch (error) {
    return `Target health failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function defaultEnvironment(sampleFile: string | null = null): BenchmarkEnvironment {
  return {
    codeIdentity: process.env.BENCHMARK_CODE_IDENTITY ?? process.env.GITHUB_SHA ?? "unknown",
    imageIdentity: process.env.BENCHMARK_IMAGE_IDENTITY ?? "unknown",
    runtimeIdentity: `${process.platform} ${process.arch} Node ${process.version}`,
    ...(process.env.BENCHMARK_CONTAINER_ID === undefined ? {} : { containerId: process.env.BENCHMARK_CONTAINER_ID }),
    measurementScope: process.env.BENCHMARK_ATTACHED === "true" ? "attached-container" : "fresh-container",
    samplerPresent: sampleFile !== null || process.env.BENCHMARK_SAMPLE_FILE !== undefined,
  };
}

function parseAggregate(value: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(value);
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
}
