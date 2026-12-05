import type { Logger } from "./ports/logger.js";

export interface ShutdownResources {
  stopAdmission(): void;
  drainSubmissions(): Promise<void>;
  stopWorkers(): Promise<void>;
  closeWebServer(): Promise<void>;
  forceCloseWebServer(): void;
  stopServerPool(): void | Promise<void>;
  disconnectDatabase(): Promise<void>;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class GracefulShutdown {
  private completion: Promise<boolean> | undefined;
  private databaseDisconnect: Promise<void> | undefined;

  constructor(
    private readonly resources: ShutdownResources,
    private readonly logger: Logger,
    private readonly timeoutMs: number,
    private readonly onDeadline: () => void,
  ) {
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
      throw new Error("shutdown timeout must be positive");
    }
  }

  shutdown(signal: string): Promise<boolean> {
    this.completion ??= this.execute(signal);
    return this.completion;
  }

  private async execute(signal: string): Promise<boolean> {
    this.logger.info("graceful shutdown started", { signal, timeoutMs: this.timeoutMs });
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        this.logger.error("graceful shutdown deadline exceeded", { timeoutMs: this.timeoutMs });
        this.trySync("forced web server close", () => this.resources.forceCloseWebServer());
        void this.attempt("database", () => this.disconnectDatabase());
        try {
          this.onDeadline();
        } catch (error) {
          this.logger.error("shutdown deadline handler failed", { error: errorMessage(error) });
        }
        resolve(false);
      }, this.timeoutMs);
    });

    const cleanup = this.performCleanup();
    const successful = await Promise.race([cleanup, deadline]);
    if (timer) clearTimeout(timer);
    if (successful) this.logger.info("graceful shutdown completed");
    return successful;
  }

  private async performCleanup(): Promise<boolean> {
    const admissionStopped = this.trySync("submission admission", () => this.resources.stopAdmission());

    // Each operation starts before any drain is awaited. Every promise is observed
    // immediately so a stalled or rejected stage cannot create an unhandled rejection.
    const workers = this.attempt("workers", () => this.resources.stopWorkers());
    const webServer = this.attempt("web server", () => this.resources.closeWebServer());
    const serverPool = this.attempt("Trivy server pool", () => this.resources.stopServerPool());
    const submissions = this.attempt("submission drain", () => this.resources.drainSubmissions());
    const stages = await Promise.all([workers, webServer, serverPool, submissions]);
    const database = await this.attempt("database", () => this.disconnectDatabase());
    return admissionStopped && stages.every(Boolean) && database;
  }

  private disconnectDatabase(): Promise<void> {
    if (!this.databaseDisconnect) {
      try {
        this.databaseDisconnect = Promise.resolve(this.resources.disconnectDatabase());
      } catch (error) {
        this.databaseDisconnect = Promise.reject(error);
      }
    }
    return this.databaseDisconnect;
  }

  private trySync(resource: string, action: () => void): boolean {
    try {
      action();
      return true;
    } catch (error) {
      this.logCleanupFailure(resource, error);
      return false;
    }
  }

  private async attempt(resource: string, action: () => void | Promise<void>): Promise<boolean> {
    try {
      await action();
      return true;
    } catch (error) {
      this.logCleanupFailure(resource, error);
      return false;
    }
  }

  private logCleanupFailure(resource: string, error: unknown): void {
    this.logger.error("shutdown cleanup failed", { resource, error: errorMessage(error) });
  }
}
