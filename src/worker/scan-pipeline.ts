import type { ScanJob } from "../domain/scan.js";
import type { Logger } from "../service/ports/logger.js";
import type { RepositoryCloner } from "../service/ports/repository-cloner.js";
import type { Scanner } from "../service/ports/scanner.js";
import type { ScanWorkspace, WorkspaceManager } from "../service/ports/workspace-manager.js";
import type { ReportProcessingService } from "../service/report-processing.js";
import type { ScanLifecycle } from "../service/scan-lifecycle.js";

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 4000);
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
    let failed = false;
    try {
      workspace = await this.workspaces.prepare(job.id);
      this.logger.info("repository clone stage started", { scanId: job.id });
      await this.cloner.clone({
        scanId: job.id,
        repositoryUrl: job.repositoryUrl,
        destination: workspace.cloneDir,
        signal,
      });
      await this.scanner.scan({
        scanId: job.id,
        sourceDir: workspace.cloneDir,
        reportPath: workspace.reportPath,
        signal,
      });
      await this.reports.process(job.id, workspace.reportPath);
      await this.lifecycle.transitionStatus(job.id, "Finished");
      this.logger.info("scan finished", { scanId: job.id });
    } catch (error) {
      failed = true;
      const message = errorMessage(error);
      this.logger.error("scan failed", { scanId: job.id, error: message });
      await this.lifecycle.transitionStatus(job.id, "Failed", message);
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
            await this.lifecycle.transitionStatus(job.id, "Failed", message);
          }
        }
      }
    }
  }
}
