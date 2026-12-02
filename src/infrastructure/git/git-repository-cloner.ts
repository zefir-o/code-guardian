import type { Logger } from "../../service/ports/logger.js";
import type { CloneRepositoryInput, RepositoryCloner } from "../../service/ports/repository-cloner.js";
import { runCommand } from "../process/run-command.js";

export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

export class GitRepositoryCloner implements RepositoryCloner {
  constructor(
    private readonly logger: Logger,
    private readonly timeoutMs = CLONE_TIMEOUT_MS,
  ) {}

  async clone(input: CloneRepositoryInput): Promise<void> {
    await runCommand({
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
  }
}
