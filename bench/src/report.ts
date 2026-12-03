import type { BenchmarkRun } from "../generated/prisma/index.js";
import type { CompareCommand, IdCommand } from "./config.js";
import { evaluateBudgets, type RunMetricsSnapshot } from "./metrics.js";
import { BenchmarkStore } from "./store.js";

export interface ReportCommandResult {
  readonly output: string;
  readonly exitCode: number;
}

export async function executeReportCommand(command: IdCommand): Promise<ReportCommandResult> {
  if (command.operation !== "report") throw new Error("Report command requires a run ID");
  const store = new BenchmarkStore(command.databaseUrl);
  try {
    const report = await buildRunReport(store, command.runId);
    return {
      output: command.json ? JSON.stringify(redactSecrets(report), null, 2) : humanReport(report),
      exitCode: report.state === "Completed" ? 0 : report.state === "Interrupted" ? 2 : 1,
    };
  } finally {
    await store.close();
  }
}

export async function executeCompareCommand(command: CompareCommand): Promise<ReportCommandResult> {
  const store = new BenchmarkStore(command.databaseUrl);
  try {
    const [baseline, candidate] = await Promise.all([
      buildRunReport(store, command.baseline),
      buildRunReport(store, command.candidate),
    ]);
    const comparison = compareRunReports(baseline, candidate);
    const budgets = evaluateBudgets(candidate.aggregates, command);
    const output = { ...comparison, budgets };
    return {
      output: command.json ? JSON.stringify(redactSecrets(output), null, 2) : humanComparison(output),
      exitCode: budgets.declared && !budgets.passed ? 1 : 0,
    };
  } finally {
    await store.close();
  }
}

export async function buildRunReport(store: BenchmarkStore, runId: string): Promise<RunReport> {
  const run = await store.getRun(runId);
  if (run === null) throw new Error(`Benchmark run '${runId}' does not exist`);
  const [outcomeCounts, categoryCounts, cycleCount, memory] = await Promise.all([
    store.client.benchmarkCase.groupBy({
      by: ["expectation", "correct"],
      where: { runId },
      _count: { _all: true },
      orderBy: [{ expectation: "asc" }, { correct: "asc" }],
    }),
    store.client.benchmarkCase.groupBy({ by: ["category"], where: { runId }, _count: { _all: true }, orderBy: { category: "asc" } }),
    store.client.benchmarkCycle.count({ where: { runId } }),
    store.resourceEvidence(runId),
  ]);
  return {
    id: run.id,
    state: run.state,
    profile: run.profile,
    target: run.target,
    seed: run.seed,
    corpusVersion: run.corpusVersion,
    createdAt: run.createdAt.toISOString(),
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt?.toISOString() ?? null,
    identity: {
      code: run.codeIdentity,
      image: run.imageIdentity,
      runtime: run.runtimeIdentity,
    },
    config: objectValue(run.configJson),
    environment: objectValue(run.environmentJson),
    aggregates: metricsValue(run.aggregateJson),
    outcomeCounts: outcomeCounts.map((row) => ({ expectation: row.expectation, correct: row.correct, count: row._count._all })),
    categoryCounts: Object.fromEntries(categoryCounts.map((row) => [row.category, row._count._all])),
    cycleCount,
    memory,
    terminalError: run.terminalError,
  };
}

export interface RunReport {
  readonly id: string;
  readonly state: string;
  readonly profile: string;
  readonly target: string;
  readonly seed: string;
  readonly corpusVersion: string;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly identity: { readonly code: string; readonly image: string; readonly runtime: string };
  readonly config: Record<string, unknown>;
  readonly environment: Record<string, unknown>;
  readonly aggregates: RunMetricsSnapshot;
  readonly outcomeCounts: Array<{ readonly expectation: string; readonly correct: boolean; readonly count: number }>;
  readonly categoryCounts: Record<string, number>;
  readonly cycleCount: number;
  readonly memory: Awaited<ReturnType<BenchmarkStore["resourceEvidence"]>>;
  readonly terminalError: string | null;
}

export function compareRunReports(baseline: RunReport, candidate: RunReport) {
  const baselineFailureRate = failureRate(baseline.aggregates);
  const candidateFailureRate = failureRate(candidate.aggregates);
  const sameScope = baseline.environment.measurementScope === candidate.environment.measurementScope
    && baseline.environment.containerId === candidate.environment.containerId;
  return {
    baseline: baseline.id,
    candidate: candidate.id,
    correctness: {
      baselineCorrect: baseline.aggregates.correct,
      candidateCorrect: candidate.aggregates.correct,
      correctDelta: candidate.aggregates.correct - baseline.aggregates.correct,
      unexpectedFailuresDelta: candidate.aggregates.unexpectedFailures - baseline.aggregates.unexpectedFailures,
      categoryDifferences: categoryDifferences(baseline.categoryCounts, candidate.categoryCounts),
    },
    throughput: difference("requests/second", baseline.aggregates.throughputPerSecond, candidate.aggregates.throughputPerSecond),
    latencyMs: {
      p50: difference("ms", baseline.aggregates.latency.p50Ms, candidate.aggregates.latency.p50Ms),
      p95: difference("ms", baseline.aggregates.latency.p95Ms, candidate.aggregates.latency.p95Ms),
      p99: difference("ms", baseline.aggregates.latency.p99Ms, candidate.aggregates.latency.p99Ms),
      method: candidate.aggregates.latency.method,
      exact: false,
    },
    memoryBytes: {
      kernelPeak: difference("bytes", nullableNumber(baseline.memory.kernelPeakBytes), nullableNumber(candidate.memory.kernelPeakBytes)),
      sampledCurrentMax: difference("bytes", nullableNumber(baseline.memory.sampledMaxima.cgroupCurrentBytes), nullableNumber(candidate.memory.sampledMaxima.cgroupCurrentBytes)),
      comparableScope: sameScope,
      caveat: sameScope ? "Kernel peak is separate from sampled current maxima." : "Container identity or measurement scope differs; memory trends are informational.",
    },
    failureRate: difference("ratio", baselineFailureRate, candidateFailureRate),
  };
}

export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [
      key,
      /token|secret|password|authorization|api[_-]?key|credential/i.test(key) && typeof entry !== "number" && typeof entry !== "boolean" ? "[redacted]" : redactSecrets(entry),
    ]));
  }
  if (typeof value === "string") {
    return value
      .replace(/Bearer\s+[^\s]+/gi, "Bearer [redacted]")
      .replace(/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/gi, "$1[redacted]@")
      .replace(/((?:TRIVY_TOKEN|API_TOKEN|PASSWORD)=)[^\s]+/g, "$1[redacted]");
  }
  return value;
}

function humanReport(report: RunReport): string {
  const metrics = report.aggregates;
  const lines = [
    `Benchmark ${report.id}: ${report.state} (${report.profile})`,
    `Identity: code=${report.identity.code} image=${report.identity.image} runtime=${report.identity.runtime}`,
    `Target: ${report.target}; seed=${report.seed}; corpus=${report.corpusVersion}; cycles=${report.cycleCount}`,
    `Cases: requested=${metrics.requested} executed=${metrics.executed} skipped=${metrics.skipped} correct=${metrics.correct}`,
    `Failures: unexpected=${metrics.unexpectedFailures} expected=${metrics.expectedFailures}; jobsCreated=${metrics.jobsCreated}`,
    `HTTP: ${JSON.stringify(metrics.httpStatus)}`,
    `Error codes: ${JSON.stringify(metrics.errorCodes)}`,
    `Failure classes: ${JSON.stringify(metrics.failureClasses)}`,
    `Skip reasons: ${JSON.stringify(metrics.skipReasons)}`,
    `Duration: ${metrics.durationMs}ms; throughput=${metrics.throughputPerSecond.toFixed(3)} requests/second`,
    `Latency (${metrics.latency.method}): count=${metrics.latency.count} min=${nullable(metrics.latency.minMs)}ms mean=${nullable(metrics.latency.meanMs)}ms max=${nullable(metrics.latency.maxMs)}ms p50=${nullable(metrics.latency.p50Ms)}ms p95=${nullable(metrics.latency.p95Ms)}ms p99=${nullable(metrics.latency.p99Ms)}ms`,
    `Outcome counts: ${JSON.stringify(report.outcomeCounts)}`,
    `Categories: ${JSON.stringify(report.categoryCounts)}`,
    `Memory: ${report.memory.verdict}; sampledCurrentMax=${nullable(report.memory.sampledMaxima.cgroupCurrentBytes)} bytes; kernelPeak=${nullable(report.memory.kernelPeakBytes)} bytes; effectiveLimit=${nullable(report.memory.effectiveLimitBytes)} bytes; headroom=${nullable(report.memory.headroomBytes)} bytes`,
    ...report.memory.caveats.map((caveat) => `Memory caveat: ${caveat}`),
    `Database: ${metrics.databaseBytes} bytes`,
    `Terminal error: ${report.terminalError ?? "none"}`,
  ];
  return redactSecrets(lines.join("\n")) as string;
}

function humanComparison(comparison: ReturnType<typeof compareRunReports> & { budgets: { declared: boolean; passed: boolean; violations: string[] } }): string {
  return [
    `Baseline ${comparison.baseline} -> candidate ${comparison.candidate}`,
    `Correctness delta: ${comparison.correctness.correctDelta}; unexpected failure delta: ${comparison.correctness.unexpectedFailuresDelta}`,
    `Category differences: ${JSON.stringify(comparison.correctness.categoryDifferences)}`,
    `Throughput: ${JSON.stringify(comparison.throughput)}`,
    `Latency: ${JSON.stringify(comparison.latencyMs)}`,
    `Memory: ${JSON.stringify(comparison.memoryBytes)}`,
    `Failure rate: ${JSON.stringify(comparison.failureRate)}`,
    `Budgets: ${comparison.budgets.declared ? comparison.budgets.passed ? "passed" : "failed" : "not declared; comparison is informational"}`,
    ...comparison.budgets.violations.map((violation) => `Budget violation: ${violation}`),
  ].join("\n");
}

function metricsValue(json: string): RunMetricsSnapshot {
  const value = objectValue(json);
  return value as unknown as RunMetricsSnapshot;
}

function objectValue(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json);
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function failureRate(metrics: RunMetricsSnapshot): number {
  return metrics.executed === 0 ? 0 : metrics.unexpectedFailures / metrics.executed;
}

function difference(unit: string, baseline: number | null, candidate: number | null) {
  const delta = baseline === null || candidate === null ? null : candidate - baseline;
  return {
    unit,
    baseline,
    candidate,
    delta,
    percentDelta: delta === null || baseline === null || baseline === 0 ? null : delta / baseline * 100,
  };
}

function categoryDifferences(baseline: Record<string, number>, candidate: Record<string, number>): Record<string, number> {
  const keys = new Set([...Object.keys(baseline), ...Object.keys(candidate)]);
  return Object.fromEntries([...keys].sort().map((key) => [key, (candidate[key] ?? 0) - (baseline[key] ?? 0)]));
}

function nullableNumber(value: string | null): number | null {
  return value === null ? null : Number(value);
}

function nullable(value: number | string | null): string {
  return value === null ? "unavailable" : typeof value === "number" ? Number.isInteger(value) ? String(value) : value.toFixed(3) : value;
}
