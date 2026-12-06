import type { ScanFailure, ScanJob } from "../domain/scan.js";
import { ScanFailureError } from "../service/errors.js";
import type { Logger } from "../service/ports/logger.js";
import type { RepositoryCloner } from "../service/ports/repository-cloner.js";
import type { Scanner } from "../service/ports/scanner.js";
import type { ScanWorkspace, WorkspaceManager } from "../service/ports/workspace-manager.js";
import type { ReportProcessingService } from "../service/report-processing.js";
import type { ScanLifecycle } from "../service/scan-lifecycle.js";

type ScanStage = "preparation" | "clone" | "scan" | "report" | "finalization";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 4000);
}

function isDiskFullError(error: unknown): boolean {
  const visited = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null) {
    if (visited.has(current)) return false;
    visited.add(current);
    if ("code" in current && current.code === "ENOSPC") return true;
    if ("code" in current && current.code === "ERR_SQLITE_ERROR" && "errcode" in current && current.errcode === 13) {
      return true;
    }
    current = "cause" in current ? current.cause : undefined;
  }
  return false;
}

function classifyFailure(error: unknown, stage: ScanStage, signal?: AbortSignal): ScanFailure {
  const message = errorMessage(error);
  if (isDiskFullError(error)) return { code: "DISK_FULL", message };
  if (error instanceof ScanFailureError) return { code: error.failure.code, message };
  if (signal?.aborted) return { code: "SCAN_ABORTED", message };
  switch (stage) {
    case "preparation":
      return { code: "WORKSPACE_PREPARATION_FAILED", message };
    case "clone":
      return { code: "CLONE_FAILED", message };
    case "report":
      return { code: "REPORT_PROCESSING_FAILED", message };
    case "scan":
    case "finalization":
      return { code: "SCAN_FAILED", message };
  }
}

export class ScanPipeline {
  private readonly pendingFailures = new Map<string, ScanFailure>();
  private pendingFailureRetry: Promise<void> | undefined;

  constructor(
    private readonly lifecycle: ScanLifecycle,
    private readonly scanner: Scanner,
    private readonly workspaces: WorkspaceManager,
    private readonly cloner: RepositoryCloner,
    private readonly reports: ReportProcessingService,
    private readonly logger: Logger,
  ) {}

  async retryPendingFailures(): Promise<void> {
    const retry = this.pendingFailureRetry ?? this.retryPendingFailuresNow();
    this.pendingFailureRetry = retry;
    try {
      await retry;
    } finally {
      if (this.pendingFailureRetry === retry) this.pendingFailureRetry = undefined;
    }
  }

  private async retryPendingFailuresNow(): Promise<void> {
    for (const [scanId, failure] of this.pendingFailures) {
      await this.lifecycle.transitionStatus(scanId, { status: "Failed", failure });
      this.pendingFailures.delete(scanId);
    }
  }

  private async persistFailure(scanId: string, failure: ScanFailure): Promise<void> {
    try {
      await this.lifecycle.transitionStatus(scanId, { status: "Failed", failure });
    } catch (error) {
      this.pendingFailures.set(scanId, failure);
      this.logger.error("scan failure persistence failed", {
        scanId,
        errorCode: failure.code,
        error: errorMessage(error),
      });
    }
  }

  async run(job: ScanJob, signal?: AbortSignal): Promise<void> {
    let workspace: ScanWorkspace | undefined;
    let stage: ScanStage = "preparation";
    let failed = false;
    try {
      signal?.throwIfAborted();
      workspace = await this.workspaces.prepare(job.id);
      signal?.throwIfAborted();
      stage = "clone";
      this.logger.info("repository clone stage started", { scanId: job.id });
      await this.cloner.clone({
        scanId: job.id,
        repositoryUrl: job.repositoryUrl,
        destination: workspace.cloneDir,
        signal,
      });
      stage = "scan";
      await this.scanner.scan({
        scanId: job.id,
        sourceDir: workspace.cloneDir,
        reportPath: workspace.reportPath,
        signal,
      });
      stage = "report";
      await this.reports.process(job.id, workspace.reportPath, signal);
    } catch (error) {
      failed = true;
      const failure = classifyFailure(error, stage, signal);
      this.logger.error("scan failed", { scanId: job.id, errorCode: failure.code, error: failure.message });
      await this.persistFailure(job.id, failure);
    } finally {
      if (workspace) {
        this.logger.info("workspace cleanup started", { scanId: job.id, workspace: workspace.root });
        try {
          await this.workspaces.cleanup(workspace);
          this.logger.info("workspace cleanup completed", { scanId: job.id });
        } catch (error) {
          const message = `workspace cleanup failed: ${errorMessage(error)}`;
          this.logger.error("workspace cleanup failed", { scanId: job.id, error: message });
          if (!failed) {
            failed = true;
            await this.persistFailure(job.id, { code: "WORKSPACE_CLEANUP_FAILED", message });
          }
        }
      }
    }
    if (failed) return;

    stage = "finalization";
    try {
      await this.lifecycle.transitionStatus(job.id, { status: "Finished" });
    } catch (error) {
      const failure = classifyFailure(error, stage, signal);
      this.logger.error("scan failed", { scanId: job.id, errorCode: failure.code, error: failure.message });
      await this.persistFailure(job.id, failure);
      return;
    }
    this.logger.info("scan finished", { scanId: job.id });
  }
}
