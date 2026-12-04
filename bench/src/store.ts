import { stat } from "node:fs/promises";

import { PrismaBetterSqlite3 } from "@prisma/adapter-better-sqlite3";
import { PrismaClient, type BenchmarkRun, type Prisma } from "../generated/prisma/client.js";
import type { BenchmarkRunConfig } from "./config.js";
import { resolveBenchmarkDatabaseUrl } from "./database-url.js";

export const BENCHMARK_RUN_STATES = ["Running", "Completed", "CompletedWithFailures", "Interrupted", "Failed", "Inconclusive"] as const;
export type BenchmarkRunState = (typeof BENCHMARK_RUN_STATES)[number];

export interface BenchmarkEnvironment {
  readonly codeIdentity: string;
  readonly imageIdentity: string;
  readonly runtimeIdentity: string;
  readonly containerId?: string;
  readonly measurementScope: "fresh-container" | "attached-container" | "process-only";
  readonly samplerPresent: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface BenchmarkCaseResult {
  readonly caseId: string;
  readonly ordinal: number;
  readonly category: string;
  readonly payloadJson: string;
  readonly expectation: string;
  readonly httpStatus?: number;
  readonly scanId?: string;
  readonly scanStatus?: string;
  readonly errorCode?: string;
  readonly latencyMs?: number;
  readonly terminalLatencyMs?: number;
  readonly correct: boolean;
  readonly failureClass?: string;
  readonly skipReason?: string;
  readonly details?: Readonly<Record<string, unknown>>;
  readonly completedAt?: Date;
}

export interface BenchmarkResourceSampleInput {
  readonly containerId: string;
  readonly timestamp: Date;
  readonly elapsedMs: number;
  readonly serviceRssBytes?: bigint;
  readonly gitRssBytes?: bigint;
  readonly trivyRssBytes?: bigint;
  readonly processCount?: number;
  readonly cgroupCurrentBytes?: bigint;
  readonly cgroupPeakBytes?: bigint;
  readonly configuredLimit?: bigint;
  readonly effectiveLimit?: bigint;
  readonly accountingStatus: "available" | "unavailable" | "sampler-failed";
  readonly samplerPresent?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface BenchmarkCycleResult {
  readonly cycle: number;
  readonly summary: object;
  readonly startedAt: Date;
  readonly finishedAt: Date;
}

export interface BenchmarkResourceEvidence {
  readonly sampleCount: number;
  readonly accountingStatusCounts: Record<string, number>;
  readonly sampledMaxima: {
    readonly serviceRssBytes: string | null;
    readonly gitRssBytes: string | null;
    readonly trivyRssBytes: string | null;
    readonly cgroupCurrentBytes: string | null;
  };
  readonly kernelPeakBytes: string | null;
  readonly configuredLimitBytes: string | null;
  readonly effectiveLimitBytes: string | null;
  readonly headroomBytes: string | null;
  readonly verdict: "available" | "inconclusive" | "limit-exceeded";
  readonly caveats: string[];
}

export class BenchmarkStore {
  readonly client: PrismaClient;
  readonly databaseUrl: string;

  public constructor(databaseUrl: string, client?: PrismaClient) {
    this.databaseUrl = resolveBenchmarkDatabaseUrl(databaseUrl);
    this.client = client ?? new PrismaClient({
      adapter: new PrismaBetterSqlite3(
        { url: this.databaseUrl },
        { timestampFormat: "unixepoch-ms" },
      ),
    });
  }

  public async close(): Promise<void> {
    await this.client.$disconnect();
  }

  public async createRun(id: string, config: BenchmarkRunConfig, environment: BenchmarkEnvironment): Promise<BenchmarkRun> {
    return this.client.benchmarkRun.create({
      data: {
        id,
        profile: config.profile,
        corpusVersion: config.corpusVersion,
        seed: String(config.seed),
        configJson: JSON.stringify(config),
        environmentJson: JSON.stringify(environment),
        target: config.target,
        codeIdentity: environment.codeIdentity,
        imageIdentity: environment.imageIdentity,
        runtimeIdentity: environment.runtimeIdentity,
        requested: config.cases,
      },
    });
  }

  public async getRun(runId: string): Promise<BenchmarkRun | null> {
    return this.client.benchmarkRun.findUnique({ where: { id: runId } });
  }

  public async listRuns(): Promise<BenchmarkRun[]> {
    return this.client.benchmarkRun.findMany({ orderBy: { createdAt: "asc" } });
  }

  public async appendCases(
    runId: string,
    cases: readonly BenchmarkCaseResult[],
    checkpoint: { readonly nextOrdinal: number; readonly cycle?: number },
  ): Promise<void> {
    if (cases.length === 0) {
      await this.client.benchmarkRun.update({ where: { id: runId }, data: checkpoint });
      return;
    }
    await this.client.$transaction(async (transaction) => {
      for (const result of cases) {
        await transaction.benchmarkCase.create({ data: caseData(runId, result) });
      }
      await transaction.benchmarkRun.update({
        where: { id: runId },
        data: {
          nextOrdinal: checkpoint.nextOrdinal,
          ...(checkpoint.cycle === undefined ? {} : { cycle: checkpoint.cycle }),
          executed: { increment: cases.filter((result) => result.skipReason === undefined).length },
          skipped: { increment: cases.filter((result) => result.skipReason !== undefined).length },
        },
      });
    });
  }

  public async recordResourceSamples(runId: string, samples: readonly BenchmarkResourceSampleInput[]): Promise<void> {
    if (samples.length === 0) return;
    await this.client.$transaction(async (transaction) => {
      for (const sample of samples) {
        const data = resourceSampleData(runId, sample);
        await transaction.benchmarkResourceSample.upsert({
          where: {
            runId_containerId_timestamp: {
              runId,
              containerId: sample.containerId,
              timestamp: sample.timestamp,
            },
          },
          create: data,
          update: {},
        });
      }
    });
  }

  public async recordCycle(runId: string, result: BenchmarkCycleResult): Promise<void> {
    await this.client.$transaction([
      this.client.benchmarkCycle.create({
        data: {
          runId,
          cycle: result.cycle,
          summaryJson: JSON.stringify(result.summary),
          startedAt: result.startedAt,
          finishedAt: result.finishedAt,
        },
      }),
      this.client.benchmarkRun.update({ where: { id: runId }, data: { cycle: result.cycle } }),
    ]);
  }

  public async finishRun(
    runId: string,
    state: Exclude<BenchmarkRunState, "Running">,
    aggregates: Readonly<Record<string, unknown>>,
    terminalError?: string,
  ): Promise<void> {
    await this.client.benchmarkRun.update({
      where: { id: runId },
      data: {
        state,
        aggregateJson: JSON.stringify(aggregates),
        terminalError,
        finishedAt: new Date(),
      },
    });
  }

  public async databaseBytes(): Promise<number> {
    if (!this.databaseUrl.startsWith("file:")) return 0;
    const path = this.databaseUrl.slice("file:".length);
    try {
      const main = await stat(path);
      const wal = await stat(`${path}-wal`).catch(() => null);
      return main.size + (wal?.size ?? 0);
    } catch {
      return 0;
    }
  }

  public async countCases(runId: string): Promise<number> {
    return this.client.benchmarkCase.count({ where: { runId } });
  }

  public async hasCase(runId: string, caseId: string): Promise<boolean> {
    return await this.client.benchmarkCase.findUnique({ where: { runId_caseId: { runId, caseId } }, select: { id: true } }) !== null;
  }

  public async countConsumedRealScans(runId: string): Promise<number> {
    return this.client.benchmarkCase.count({
      where: {
        runId,
        expectation: { in: ["accepted-finished", "accepted-clone-failed"] },
        scanId: { not: null },
      },
    });
  }

  public async markResumed(runId: string): Promise<void> {
    const resumed = await this.client.benchmarkRun.updateMany({
      where: { id: runId, state: "Interrupted" },
      data: { state: "Running", finishedAt: null, terminalError: null },
    });
    if (resumed.count !== 1) throw new Error("Only an Interrupted benchmark run can be resumed");
  }

  public async addRequested(runId: string, additional: number): Promise<void> {
    await this.client.benchmarkRun.update({ where: { id: runId }, data: { requested: { increment: additional } } });
  }

  public async resourceEvidence(runId: string): Promise<BenchmarkResourceEvidence> {
    const [aggregate, statuses, minimumHeadroomRows] = await Promise.all([
      this.client.benchmarkResourceSample.aggregate({
        where: { runId },
        _count: { _all: true },
        _max: {
          serviceRssBytes: true,
          gitRssBytes: true,
          trivyRssBytes: true,
          cgroupCurrentBytes: true,
          cgroupPeakBytes: true,
          configuredLimit: true,
        },
      }),
      this.client.benchmarkResourceSample.groupBy({ by: ["accountingStatus"], where: { runId }, _count: { _all: true } }),
      this.client.$queryRaw<Array<{ cgroupPeakBytes: bigint; effectiveLimit: bigint }>>`
        SELECT "cgroupPeakBytes", "effectiveLimit"
        FROM "benchmark_resource_samples"
        WHERE "runId" = ${runId}
          AND "cgroupPeakBytes" IS NOT NULL
          AND "effectiveLimit" IS NOT NULL
        ORDER BY ("effectiveLimit" - "cgroupPeakBytes") ASC, "cgroupPeakBytes" DESC, "effectiveLimit" ASC
        LIMIT 1
      `,
    ]);
    const counts = Object.fromEntries(statuses.map((status) => [status.accountingStatus, status._count._all]));
    const minimumHeadroom = minimumHeadroomRows[0];
    const kernelPeakBytes = minimumHeadroom
      ? minimumHeadroom.cgroupPeakBytes.toString()
      : bigintString(aggregate._max.cgroupPeakBytes);
    const effectiveLimitBytes = minimumHeadroom?.effectiveLimit.toString() ?? null;
    const headroomBytes = minimumHeadroom
      ? (minimumHeadroom.effectiveLimit - minimumHeadroom.cgroupPeakBytes).toString()
      : null;
    const limitExceeded = minimumHeadroom !== undefined && minimumHeadroom.cgroupPeakBytes > minimumHeadroom.effectiveLimit;
    const inconclusive = aggregate._count._all === 0
      || (counts.available ?? 0) === 0
      || (counts.unavailable ?? 0) > 0
      || (counts["sampler-failed"] ?? 0) > 0
      || kernelPeakBytes === null
      || effectiveLimitBytes === null;
    return {
      sampleCount: aggregate._count._all,
      accountingStatusCounts: counts,
      sampledMaxima: {
        serviceRssBytes: bigintString(aggregate._max.serviceRssBytes),
        gitRssBytes: bigintString(aggregate._max.gitRssBytes),
        trivyRssBytes: bigintString(aggregate._max.trivyRssBytes),
        cgroupCurrentBytes: bigintString(aggregate._max.cgroupCurrentBytes),
      },
      kernelPeakBytes,
      configuredLimitBytes: bigintString(aggregate._max.configuredLimit),
      effectiveLimitBytes,
      headroomBytes,
      verdict: limitExceeded ? "limit-exceeded" : inconclusive ? "inconclusive" : "available",
      caveats: [
        "Sampled process/current maxima are not kernel lifetime peaks.",
        "Only cgroup memory.peak or v1 memory.max_usage_in_bytes supplies kernel peak evidence.",
        ...(inconclusive ? ["Memory compliance is not claimed because reliable accounting is incomplete."] : []),
        ...(limitExceeded ? ["Kernel peak memory exceeds the effective cgroup limit; the workload fails its memory budget."] : []),
      ],
    };
  }
}

function caseData(runId: string, result: BenchmarkCaseResult): Prisma.BenchmarkCaseCreateInput {
  return {
    run: { connect: { id: runId } },
    caseId: result.caseId,
    ordinal: result.ordinal,
    category: result.category,
    payloadJson: result.payloadJson,
    expectation: result.expectation,
    httpStatus: result.httpStatus,
    scanId: result.scanId,
    scanStatus: result.scanStatus,
    errorCode: result.errorCode,
    latencyMs: result.latencyMs,
    terminalLatencyMs: result.terminalLatencyMs,
    correct: result.correct,
    failureClass: result.failureClass,
    skipReason: result.skipReason,
    detailsJson: JSON.stringify(result.details ?? {}),
    ...(result.completedAt === undefined ? {} : { completedAt: result.completedAt }),
  };
}

function resourceSampleData(runId: string, sample: BenchmarkResourceSampleInput): Prisma.BenchmarkResourceSampleCreateInput {
  return {
    run: { connect: { id: runId } },
    containerId: sample.containerId,
    timestamp: sample.timestamp,
    elapsedMs: sample.elapsedMs,
    serviceRssBytes: sample.serviceRssBytes,
    gitRssBytes: sample.gitRssBytes,
    trivyRssBytes: sample.trivyRssBytes,
    processCount: sample.processCount,
    cgroupCurrentBytes: sample.cgroupCurrentBytes,
    cgroupPeakBytes: sample.cgroupPeakBytes,
    configuredLimit: sample.configuredLimit,
    effectiveLimit: sample.effectiveLimit,
    accountingStatus: sample.accountingStatus,
    samplerPresent: sample.samplerPresent ?? true,
    detailsJson: JSON.stringify(sample.details ?? {}),
  };
}

function bigintString(value: bigint | null): string | null {
  return value === null ? null : value.toString();
}
