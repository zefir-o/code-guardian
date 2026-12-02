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

function classifyFailure(error: unknown, stage: ScanStage, signal?: AbortSignal): ScanFailure {
  const message = errorMessage(error);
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
  constructor(
    private readonly lifecycle: ScanLifecycle,
    private readonly scanner: Scanner,
    private readonly workspaces: WorkspaceManager,
    private readonly cloner: RepositoryCloner,
    private readonly reports: ReportProcessingService,
    private readonly logger: Logger,
  ) {}

  async run(job: ScanJob, signal?: AbortSignal): Promise<void> {
    let workspace: ScanWorkspace | undefined;
    let stage: ScanStage = "preparation";
    let failed = false;
    try {
      workspace = await this.workspaces.prepare(job.id);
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
      await this.reports.process(job.id, workspace.reportPath);
      stage = "finalization";
      await this.lifecycle.transitionStatus(job.id, { status: "Finished" });
      this.logger.info("scan finished", { scanId: job.id });
    } catch (error) {
      failed = true;
      const failure = classifyFailure(error, stage, signal);
      this.logger.error("scan failed", { scanId: job.id, errorCode: failure.code, error: failure.message });
      await this.lifecycle.transitionStatus(job.id, { status: "Failed", failure });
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
            await this.lifecycle.transitionStatus(job.id, {
              status: "Failed",
              failure: { code: "WORKSPACE_CLEANUP_FAILED", message },
            });
          }
        }
      }
    }
  }
}
