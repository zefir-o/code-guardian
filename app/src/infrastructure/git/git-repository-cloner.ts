import { ScanFailureError } from "../../service/errors.js";
import type { Logger } from "../../service/ports/logger.js";
import type { CloneRepositoryInput, RepositoryCloner } from "../../service/ports/repository-cloner.js";
import { CommandExecutionError, runCommand, type CommandRunner } from "../process/run-command.js";

export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

export class GitRepositoryCloner implements RepositoryCloner {
  constructor(
    private readonly logger: Logger,
    private readonly timeoutMs = CLONE_TIMEOUT_MS,
    private readonly commandRunner: CommandRunner = runCommand,
  ) {}

  async clone(input: CloneRepositoryInput): Promise<void> {
    try {
      await this.commandRunner({
        command: "git",
        args: [
          "-c",
          "credential.helper=",
          "-c",
          "core.askPass=",
          "clone",
          "--depth",
          "1",
          "--single-branch",
          "--",
          input.repositoryUrl,
          input.destination,
        ],
        action: "repository clone",
        scanId: input.scanId,
        timeoutMs: this.timeoutMs,
        signal: input.signal,
        env: {
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "",
          SSH_ASKPASS: "",
        },
        logger: this.logger,
      });
    } catch (error) {
      if (error instanceof CommandExecutionError) {
        const code = error.reason === "timeout"
          ? "CLONE_TIMEOUT"
          : error.reason === "aborted"
            ? "SCAN_ABORTED"
            : "CLONE_FAILED";
        throw new ScanFailureError({ code, message: error.message }, { cause: error });
      }
      throw error;
    }
  }
}
