import { rm } from "node:fs/promises";
import type { Logger } from "pino";
import type { ScanJob } from "../domain/scan.js";
import type { ScanRepository } from "../persistence/scan-repository.js";
import type { Scanner } from "../scanner/scanner.js";
import { cloneRepository, type CloneInput } from "./clone.js";
import { parseReport, type ParseReportInput } from "./parse-report.js";
import {
  createWorkspace,
  ensureDiskSpace,
  workspacePaths,
  MINIMUM_FREE_BYTES,
} from "./workspace.js";

interface PipelineOptions {
  minimumFreeBytes?: number;
  cloneStage?: (input: CloneInput) => Promise<void>;
  parseStage?: (input: ParseReportInput) => Promise<void>;
}

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, 4000);
}

export class ScanPipeline {
  private readonly minimumFreeBytes: number;
  private readonly cloneStage: (input: CloneInput) => Promise<void>;
  private readonly parseStage: (input: ParseReportInput) => Promise<void>;

  constructor(
    private readonly repository: ScanRepository,
    private readonly scanner: Scanner,
    private readonly logger: Logger,
    options: PipelineOptions = {},
  ) {
    this.minimumFreeBytes = options.minimumFreeBytes ?? MINIMUM_FREE_BYTES;
    this.cloneStage = options.cloneStage ?? ((input) => cloneRepository(input, this.logger));
    this.parseStage =
      options.parseStage ?? ((input) => parseReport(input, this.repository, this.logger).then(() => undefined));
  }

  async run(job: ScanJob, signal?: AbortSignal): Promise<void> {
    const workspace = workspacePaths(job.id);
    let failed = false;
    try {
      await createWorkspace(job.id);
      await ensureDiskSpace(workspace.root, this.minimumFreeBytes);
      this.logger.info({ scanId: job.id }, "repository clone stage started");
      await this.cloneStage({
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
      await this.parseStage({ scanId: job.id, reportPath: workspace.reportPath });
      await this.repository.transitionStatus(job.id, "Finished");
      this.logger.info({ scanId: job.id }, "scan finished");
    } catch (error) {
      failed = true;
      const message = errorMessage(error);
      this.logger.error({ scanId: job.id, error: message }, "scan failed");
      await this.repository.transitionStatus(job.id, "Failed", message);
    } finally {
      this.logger.info({ scanId: job.id, workspace: workspace.root }, "workspace cleanup started");
      try {
        await rm(workspace.root, { recursive: true, force: true });
        this.logger.info({ scanId: job.id }, "workspace cleanup completed");
      } catch (error) {
        const message = `workspace cleanup failed: ${errorMessage(error)}`;
        this.logger.error({ scanId: job.id, error: message }, "workspace cleanup failed");
        if (!failed) {
          await this.repository.transitionStatus(job.id, "Failed", message);
        }
      }
    }
  }
}
