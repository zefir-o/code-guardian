import type { Logger } from "pino";
import { runCommand } from "../process/run-command.js";

export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;

export interface CloneInput {
  scanId: string;
  repositoryUrl: string;
  destination: string;
  signal?: AbortSignal;
}

export async function cloneRepository(
  input: CloneInput,
  logger: Logger,
  timeoutMs = CLONE_TIMEOUT_MS,
): Promise<void> {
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
    timeoutMs,
    signal: input.signal,
    env: {
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      SSH_ASKPASS: "",
    },
    logger,
  });
}
