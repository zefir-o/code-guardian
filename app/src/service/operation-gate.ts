import { OperationOverloadError } from "./errors.js";

interface Waiter {
  readonly signal?: AbortSignal;
  readonly onAbort: () => void;
  readonly resolve: () => void;
}

function abortError(): Error {
  const error = new Error("operation aborted");
  error.name = "AbortError";
  return error;
}

export class OperationGate {
  private active = 0;
  private readonly waiting: Waiter[] = [];

  constructor(
    private readonly limit: number,
    private readonly maxWaiting = 1_024,
  ) {
    if (!Number.isInteger(limit) || limit < 1) throw new Error("operation gate limit must be positive");
    if (!Number.isInteger(maxWaiting) || maxWaiting < 0) {
      throw new Error("operation gate waiting limit must not be negative");
    }
  }

  async run<T>(operation: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) throw abortError();
    if (this.active < this.limit) {
      this.active += 1;
    } else {
      if (this.waiting.length >= this.maxWaiting) throw new OperationOverloadError();
      await this.wait(signal);
    }
    try {
      if (signal?.aborted) throw abortError();
      return await operation();
    } finally {
      this.release();
    }
  }

  private wait(signal: AbortSignal | undefined): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        signal,
        onAbort: () => {
          const index = this.waiting.indexOf(waiter);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(abortError());
        },
        resolve,
      };
      this.waiting.push(waiter);
      signal?.addEventListener("abort", waiter.onAbort, { once: true });
    });
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) {
      next.signal?.removeEventListener("abort", next.onAbort);
      next.resolve();
    } else {
      this.active -= 1;
    }
  }
}
