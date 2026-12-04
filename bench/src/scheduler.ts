import { setTimeout as delay } from "node:timers/promises";

export interface BenchmarkClock {
  now(): number;
  sleep(milliseconds: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: BenchmarkClock = {
  now: () => Date.now(),
  sleep: async (milliseconds, signal) => {
    if (milliseconds <= 0) return;
    await delay(milliseconds, undefined, { signal });
  },
};

export type SchedulerStopReason = "duration" | "signal" | "storage-limit" | "target-fatal" | "harness-error";

export class SchedulerStopError extends Error {
  public constructor(readonly reason: SchedulerStopReason) {
    super(reason);
    this.name = "SchedulerStopError";
  }
}

export interface SchedulerContext {
  readonly signal: AbortSignal;
  readonly clock: BenchmarkClock;
  readonly scans: Semaphore;
  readonly deadline: number;
}

export interface SchedulerOptions<T, R> {
  readonly total: number;
  readonly startOrdinal?: number;
  readonly concurrency: number;
  readonly scanConcurrency: number;
  readonly requestsPerSecond: number | null;
  readonly maxDurationMs: number;
  readonly batchSize: number;
  readonly clock: BenchmarkClock;
  readonly signal?: AbortSignal;
  readonly caseAt: (ordinal: number) => Promise<T | undefined> | T | undefined;
  readonly execute: (item: T, ordinal: number, context: SchedulerContext) => Promise<R>;
  readonly writeBatch: (results: readonly R[], nextOrdinal: number) => Promise<void>;
}

export interface SchedulerResult {
  readonly nextOrdinal: number;
  readonly processed: number;
  readonly stopReason: SchedulerStopReason | null;
  readonly error: Error | null;
}

export class BoundedScheduler<T, R> {
  private nextOrdinal: number;
  private processed = 0;
  private stopReason: SchedulerStopReason | null = null;
  private error: Error | null = null;
  private readonly controller = new AbortController();

  public constructor(private readonly options: SchedulerOptions<T, R>) {
    this.nextOrdinal = options.startOrdinal ?? 0;
  }

  public async run(): Promise<SchedulerResult> {
    const deadline = this.options.clock.now() + this.options.maxDurationMs;
    const rateLimiter = new RateLimiter(this.options.requestsPerSecond, this.options.clock);
    const scans = new Semaphore(this.options.scanConcurrency);
    let durableNextOrdinal = this.nextOrdinal;
    const completedOrdinals = new Set<number>();
    const checkpointFor = (ordinals: readonly number[]): number => {
      const candidates = new Set(completedOrdinals);
      for (const ordinal of ordinals) candidates.add(ordinal);
      let checkpoint = durableNextOrdinal;
      while (candidates.has(checkpoint)) checkpoint += 1;
      return checkpoint;
    };
    const batcher = new ResultBatcher<R>(this.options.batchSize, async (entries) => {
      const ordinals = entries.map((entry) => entry.ordinal);
      const checkpoint = checkpointFor(ordinals);
      await this.options.writeBatch(entries.map((entry) => entry.result), checkpoint);
      for (const ordinal of ordinals) completedOrdinals.add(ordinal);
      durableNextOrdinal = checkpoint;
      for (const ordinal of completedOrdinals) {
        if (ordinal < durableNextOrdinal) completedOrdinals.delete(ordinal);
      }
    });
    const externalSignal = this.options.signal;
    const abort = () => this.stop("signal");
    if (externalSignal?.aborted) this.stop("signal");
    externalSignal?.addEventListener("abort", abort, { once: true });
    const deadlineTask = this.options.clock.sleep(this.options.maxDurationMs, this.controller.signal).then(() => {
      this.stop("duration");
    }).catch(() => undefined);
    const context: SchedulerContext = { signal: this.controller.signal, clock: this.options.clock, scans, deadline };
    const workers: Array<Promise<void>> = Array.from({ length: Math.min(this.options.concurrency, Math.max(1, this.options.total - this.nextOrdinal)) }, async (): Promise<void> => {
      while (this.stopReason === null && this.nextOrdinal < this.options.total) {
        try {
          await rateLimiter.wait(this.controller.signal);
          if (this.stopReason !== null || this.options.clock.now() >= deadline || this.nextOrdinal >= this.options.total) {
            if (this.stopReason === null && this.options.clock.now() >= deadline) this.stop("duration");
            break;
          }
          const ordinal = this.nextOrdinal;
          this.nextOrdinal += 1;
          const item = await this.options.caseAt(ordinal);
          if (item === undefined) {
            completedOrdinals.add(ordinal);
            continue;
          }
          const result = await this.options.execute(item, ordinal, context);
          await batcher.add(result, ordinal);
          this.processed += 1;
        } catch (error) {
          if (this.controller.signal.aborted && this.stopReason !== null) break;
          this.error = error instanceof Error ? error : new Error(String(error));
          this.stop(error instanceof SchedulerStopError ? error.reason : "harness-error");
          break;
        }
      }
    });
    await Promise.all(workers);
    try {
      await batcher.flush();
      const finalCheckpoint = checkpointFor([]);
      if (finalCheckpoint !== durableNextOrdinal) {
        await this.options.writeBatch([], finalCheckpoint);
        durableNextOrdinal = finalCheckpoint;
      }
    } catch (error) {
      this.error = error instanceof Error ? error : new Error(String(error));
      if (this.stopReason === null) this.stop(error instanceof SchedulerStopError ? error.reason : "harness-error");
    }
    this.controller.abort();
    externalSignal?.removeEventListener("abort", abort);
    await deadlineTask;
    return { nextOrdinal: this.nextOrdinal, processed: this.processed, stopReason: this.stopReason, error: this.error };
  }

  public stop(reason: SchedulerStopReason): void {
    if (this.stopReason === null) this.stopReason = reason;
    this.controller.abort();
  }
}

export class Semaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];

  public constructor(readonly limit: number) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("Semaphore limit must be positive");
  }

  public get activeCount(): number {
    return this.active;
  }

  public async use<T>(operation: () => Promise<T>): Promise<T> {
    if (this.active >= this.limit) {
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.active += 1;
    }
    try {
      return await operation();
    } finally {
      const next = this.queue.shift();
      if (next !== undefined) next();
      else this.active -= 1;
    }
  }
}

class RateLimiter {
  private nextAllowed = 0;
  private readonly interval: number | null;

  public constructor(rate: number | null, private readonly clock: BenchmarkClock) {
    this.interval = rate === null ? null : 1_000 / rate;
  }

  public async wait(signal: AbortSignal): Promise<void> {
    if (this.interval === null) return;
    const now = this.clock.now();
    const start = Math.max(now, this.nextAllowed);
    this.nextAllowed = start + this.interval;
    await this.clock.sleep(start - now, signal);
  }
}

interface OrdinalResult<R> {
  readonly result: R;
  readonly ordinal: number;
}

class ResultBatcher<R> {
  private batch: Array<OrdinalResult<R>> = [];
  private chain: Promise<void> = Promise.resolve();

  public constructor(
    private readonly size: number,
    private readonly write: (entries: readonly OrdinalResult<R>[]) => Promise<void>,
  ) {}

  public async add(result: R, ordinal: number): Promise<void> {
    this.batch.push({ result, ordinal });
    if (this.batch.length < this.size) return;
    const entries = this.batch;
    this.batch = [];
    await this.enqueue(entries);
  }

  public async flush(): Promise<void> {
    if (this.batch.length > 0) {
      const entries = this.batch;
      this.batch = [];
      await this.enqueue(entries);
    }
    await this.chain;
  }

  private async enqueue(entries: readonly OrdinalResult<R>[]): Promise<void> {
    const operation = this.chain.then(() => this.write(entries));
    this.chain = operation.catch(() => undefined);
    await operation;
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}
