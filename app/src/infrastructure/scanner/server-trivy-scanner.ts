import type { Logger } from "../../service/ports/logger.js";
import type { ScanInput, Scanner } from "../../service/ports/scanner.js";
import { runCommand, type CommandRunner } from "../process/run-command.js";
import { TRIVY_TIMEOUT_MS } from "./local-trivy-scanner.js";
import { translateScannerCommandError } from "./scanner-failure.js";
import type { ServerLease, TrivyServerPool } from "./server-pool.js";

export class ServerTrivyScanner implements Scanner {
  constructor(
    private readonly pool: TrivyServerPool,
    private readonly logger: Logger,
    private readonly token?: string,
    private readonly executable = "trivy",
    private readonly timeoutMs = TRIVY_TIMEOUT_MS,
    private readonly commandRunner: CommandRunner = runCommand,
  ) {}

  async scan(input: ScanInput): Promise<void> {
    try {
      const lease: ServerLease = await this.pool.acquire(input.signal);
      try {
        await this.commandRunner({
          command: this.executable,
          args: [
            "fs",
            "--server",
            lease.url,
            "--format",
            "json",
            "--output",
            input.reportPath,
            input.sourceDir,
          ],
          action: "trivy server scan",
          scanId: input.scanId,
          timeoutMs: this.timeoutMs,
          signal: input.signal,
          env: this.token ? { TRIVY_TOKEN: this.token } : undefined,
          logger: this.logger,
        });
      } finally {
        lease.release();
      }
    } catch (error) {
      translateScannerCommandError(error);
    }
  }
}
