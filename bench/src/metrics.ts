import type { BenchmarkCaseResult } from "./store.js";

const BUCKET_COUNT = 64;

export class LatencyHistogram {
  private counts: bigint[];
  private count = 0;
  private sum = 0;
  private minimum: number | null = null;
  private maximum: number | null = null;

  public constructor(snapshot?: LatencySnapshot) {
    this.counts = snapshot === undefined
      ? Array.from({ length: BUCKET_COUNT }, () => 0n)
      : snapshot.buckets.map((count) => BigInt(count));
    if (this.counts.length !== BUCKET_COUNT) throw new Error("Invalid latency histogram bucket count");
    if (snapshot !== undefined) {
      this.count = snapshot.count;
      this.sum = snapshot.sumMs;
      this.minimum = snapshot.minMs;
      this.maximum = snapshot.maxMs;
    }
  }

  public record(milliseconds: number): void {
    if (!Number.isFinite(milliseconds) || milliseconds < 0) return;
    this.count += 1;
    this.sum += milliseconds;
    this.minimum = this.minimum === null ? milliseconds : Math.min(this.minimum, milliseconds);
    this.maximum = this.maximum === null ? milliseconds : Math.max(this.maximum, milliseconds);
    this.counts[bucketIndex(milliseconds)] = (this.counts[bucketIndex(milliseconds)] ?? 0n) + 1n;
  }

  public percentile(quantile: number): number | null {
    if (this.count === 0) return null;
    const rank = Math.max(1, Math.ceil(this.count * quantile));
    let seen = 0;
    for (let index = 0; index < this.counts.length; index += 1) {
      seen += Number(this.counts[index] ?? 0n);
      if (seen >= rank) return bucketUpperBound(index);
    }
    return this.maximum;
  }

  public snapshot(): LatencySnapshot {
    return {
      method: "fixed-log2-upper-bound-approximate",
      exact: false,
      count: this.count,
      minMs: this.minimum,
      maxMs: this.maximum,
      meanMs: this.count === 0 ? null : this.sum / this.count,
      sumMs: this.sum,
      p50Ms: this.percentile(0.50),
      p95Ms: this.percentile(0.95),
      p99Ms: this.percentile(0.99),
      buckets: this.counts.map((count) => count.toString()),
      bucketUpperBoundsMs: Array.from({ length: BUCKET_COUNT }, (_, index) => bucketUpperBound(index)),
    };
  }
}

export interface LatencySnapshot {
  readonly method: "fixed-log2-upper-bound-approximate";
  readonly exact: false;
  readonly count: number;
  readonly minMs: number | null;
  readonly maxMs: number | null;
  readonly meanMs: number | null;
  readonly sumMs: number;
  readonly p50Ms: number | null;
  readonly p95Ms: number | null;
  readonly p99Ms: number | null;
  readonly buckets: string[];
  readonly bucketUpperBoundsMs: number[];
}

export interface RunMetricsSnapshot {
  readonly requested: number;
  readonly executed: number;
  readonly skipped: number;
  readonly correct: number;
  readonly unexpectedFailures: number;
  readonly expectedFailures: number;
  readonly jobsCreated: number;
  readonly httpStatus: Record<string, number>;
  readonly errorCodes: Record<string, number>;
  readonly failureClasses: Record<string, number>;
  readonly skipReasons: Record<string, number>;
  readonly durationMs: number;
  readonly throughputPerSecond: number;
  readonly latency: LatencySnapshot;
  readonly databaseBytes: number;
}

export class RunMetrics {
  private executed = 0;
  private skipped = 0;
  private correct = 0;
  private unexpectedFailures = 0;
  private expectedFailures = 0;
  private jobsCreated = 0;
  private previousDurationMs = 0;
  private readonly httpStatus = new Map<string, number>();
  private readonly errorCodes = new Map<string, number>();
  private readonly failureClasses = new Map<string, number>();
  private readonly skipReasons = new Map<string, number>();
  private readonly latency: LatencyHistogram;

  public constructor(previous?: Partial<RunMetricsSnapshot>) {
    this.executed = previous?.executed ?? 0;
    this.skipped = previous?.skipped ?? 0;
    this.correct = previous?.correct ?? 0;
    this.unexpectedFailures = previous?.unexpectedFailures ?? 0;
    this.expectedFailures = previous?.expectedFailures ?? 0;
    this.jobsCreated = previous?.jobsCreated ?? 0;
    this.previousDurationMs = previous?.durationMs ?? 0;
    restoreDistribution(this.httpStatus, previous?.httpStatus);
    restoreDistribution(this.errorCodes, previous?.errorCodes);
    restoreDistribution(this.failureClasses, previous?.failureClasses);
    restoreDistribution(this.skipReasons, previous?.skipReasons);
    this.latency = new LatencyHistogram(previous?.latency);
  }

  public record(result: BenchmarkCaseResult): void {
    if (result.skipReason !== undefined) {
      this.skipped += 1;
      increment(this.skipReasons, result.skipReason);
    } else {
      this.executed += 1;
    }
    if (result.correct) this.correct += 1;
    else if (result.skipReason === undefined) this.unexpectedFailures += 1;
    if (result.details?.expectedFailure === true) this.expectedFailures += 1;
    const jobs = result.details?.jobsCreated;
    if (typeof jobs === "number" && Number.isFinite(jobs)) this.jobsCreated += jobs;
    if (result.httpStatus !== undefined) increment(this.httpStatus, String(result.httpStatus));
    if (result.errorCode !== undefined) increment(this.errorCodes, result.errorCode);
    if (result.failureClass !== undefined) increment(this.failureClasses, result.failureClass);
    if (result.latencyMs !== undefined) this.latency.record(result.latencyMs);
  }

  public snapshot(requested: number, elapsedMs: number, databaseBytes: number): RunMetricsSnapshot {
    const durationMs = this.previousDurationMs + elapsedMs;
    const latency = this.latency.snapshot();
    return {
      requested,
      executed: this.executed,
      skipped: this.skipped,
      correct: this.correct,
      unexpectedFailures: this.unexpectedFailures,
      expectedFailures: this.expectedFailures,
      jobsCreated: this.jobsCreated,
      httpStatus: Object.fromEntries(this.httpStatus),
      errorCodes: Object.fromEntries(this.errorCodes),
      failureClasses: Object.fromEntries(this.failureClasses),
      skipReasons: Object.fromEntries(this.skipReasons),
      durationMs,
      throughputPerSecond: durationMs <= 0 ? 0 : this.executed / (durationMs / 1_000),
      latency,
      databaseBytes,
    };
  }
}

export function evaluateBudgets(
  metrics: RunMetricsSnapshot,
  budgets: { readonly maxLatencyMs: number | null; readonly maxErrorRate: number | null; readonly minThroughput: number | null },
): { readonly declared: boolean; readonly passed: boolean; readonly violations: string[] } {
  const violations: string[] = [];
  if (budgets.maxLatencyMs !== null && (metrics.latency.p95Ms ?? Number.POSITIVE_INFINITY) > budgets.maxLatencyMs) {
    violations.push(`p95 latency ${metrics.latency.p95Ms ?? "unavailable"}ms exceeds ${budgets.maxLatencyMs}ms`);
  }
  const errorRate = metrics.executed === 0 ? 1 : metrics.unexpectedFailures / metrics.executed;
  if (budgets.maxErrorRate !== null && errorRate > budgets.maxErrorRate) {
    violations.push(`error rate ${errorRate} exceeds ${budgets.maxErrorRate}`);
  }
  if (budgets.minThroughput !== null && metrics.throughputPerSecond < budgets.minThroughput) {
    violations.push(`throughput ${metrics.throughputPerSecond}/s is below ${budgets.minThroughput}/s`);
  }
  const declared = budgets.maxLatencyMs !== null || budgets.maxErrorRate !== null || budgets.minThroughput !== null;
  return { declared, passed: violations.length === 0, violations };
}

function bucketIndex(milliseconds: number): number {
  if (milliseconds <= 1) return 0;
  return Math.min(BUCKET_COUNT - 1, Math.floor(Math.log2(milliseconds)) + 1);
}

function bucketUpperBound(index: number): number {
  if (index === 0) return 1;
  if (index === BUCKET_COUNT - 1) return Number.MAX_SAFE_INTEGER;
  return 2 ** index;
}

function increment(distribution: Map<string, number>, key: string): void {
  distribution.set(key, (distribution.get(key) ?? 0) + 1);
}

function restoreDistribution(target: Map<string, number>, source: Readonly<Record<string, number>> | undefined): void {
  for (const [key, value] of Object.entries(source ?? {})) target.set(key, value);
}
