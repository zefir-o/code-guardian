import { stat } from "node:fs/promises";
import type { Logger } from "../../service/ports/logger.js";
import type { ScanInput, Scanner } from "../../service/ports/scanner.js";
import { runCommand, type CommandRunner } from "../process/run-command.js";
import { translateScannerCommandError } from "./scanner-failure.js";

export const TRIVY_TIMEOUT_MS = 15 * 60 * 1000;

export class LocalTrivyScanner implements Scanner {
  constructor(
    private readonly logger: Logger,
    private readonly executable = "trivy",
    private readonly timeoutMs = TRIVY_TIMEOUT_MS,
    private readonly commandRunner: CommandRunner = runCommand,
  ) {}

  async scan(input: ScanInput): Promise<void> {
    try {
      await this.commandRunner({
        command: this.executable,
        args: [
          "fs",
          "--parallel",
          "1",
          "--scanners",
          "vuln",
          "--list-all-pkgs=false",
          "--format",
          "json",
          "--output",
          input.reportPath,
          input.sourceDir,
        ],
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
