import { stat } from "node:fs/promises";
import type { Logger } from "../../service/ports/logger.js";
import type { ScanInput, Scanner } from "../../service/ports/scanner.js";
import { runCommand } from "../process/run-command.js";
import { translateScannerCommandError } from "./scanner-failure.js";

export const TRIVY_TIMEOUT_MS = 15 * 60 * 1000;

export class LocalTrivyScanner implements Scanner {
  constructor(
    private readonly logger: Logger,
    private readonly executable = "trivy",
    private readonly timeoutMs = TRIVY_TIMEOUT_MS,
  ) {}

  async scan(input: ScanInput): Promise<void> {
    try {
      await runCommand({
        command: this.executable,
        args: ["fs", "--format", "json", "--output", input.reportPath, input.sourceDir],
        action: "trivy scan",
        scanId: input.scanId,
        timeoutMs: this.timeoutMs,
        signal: input.signal,
        logger: this.logger,
      });
      const report = await stat(input.reportPath);
      if (!report.isFile()) {
        throw new Error("Trivy did not produce a JSON report file");
      }
    } catch (error) {
      translateScannerCommandError(error);
    }
  }
}
