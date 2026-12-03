import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { ScanFailureError } from "../../service/errors.js";
import type { Logger } from "../../service/ports/logger.js";
import type { CloneRepositoryInput, RepositoryCloner } from "../../service/ports/repository-cloner.js";
import { CommandExecutionError, runCommand, type CommandRunner } from "../process/run-command.js";

export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;
export const CLONE_MAX_BYTES = 1024 * 1024 * 1024;
const CLONE_SIZE_CHECK_INTERVAL_MS = 1_000;

type DirectorySizeReader = (path: string) => Promise<number>;

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

async function directorySize(path: string): Promise<number> {
  let bytes = 0;
  const pending = [path];
  while (pending.length > 0) {
    const current = pending.pop();
    if (!current) break;
    const directory = await opendir(current);
    for await (const entry of directory) {
      const entryPath = join(current, entry.name);
      if (entry.isDirectory()) pending.push(entryPath);
      else bytes += (await lstat(entryPath)).size;
    }
  }
  return bytes;
}

export class GitRepositoryCloner implements RepositoryCloner {
  constructor(
    private readonly logger: Logger,
    private readonly timeoutMs = CLONE_TIMEOUT_MS,
    private readonly maxBytes = CLONE_MAX_BYTES,
    private readonly commandRunner: CommandRunner = runCommand,
    private readonly readDirectorySize: DirectorySizeReader = directorySize,
    private readonly sizeCheckIntervalMs = CLONE_SIZE_CHECK_INTERVAL_MS,
  ) {}

  async clone(input: CloneRepositoryInput): Promise<void> {
    const controller = new AbortController();
    let observedBytes: number | undefined;
    let sizeCheckError: unknown;
    const abort = (): void => controller.abort(input.signal?.reason);
    if (input.signal?.aborted) abort();
    else input.signal?.addEventListener("abort", abort, { once: true });

    const checkSize = async (allowMissing: boolean): Promise<void> => {
      try {
        const bytes = await this.readDirectorySize(input.destination);
        if (bytes > this.maxBytes) {
          if (observedBytes === undefined) {
            this.logger.warn("repository clone size limit exceeded", {
              scanId: input.scanId,
              observedBytes: bytes,
              limitBytes: this.maxBytes,
            });
          }
          observedBytes = bytes;
          controller.abort();
        }
      } catch (error) {
        if (allowMissing && errorCode(error) === "ENOENT") return;
        sizeCheckError = error;
        controller.abort();
      }
    };

    let activeCheck: Promise<void> | undefined;
    const monitor = setInterval(() => {
      if (activeCheck || controller.signal.aborted) return;
      activeCheck = checkSize(true).finally(() => { activeCheck = undefined; });
    }, this.sizeCheckIntervalMs);
    monitor.unref();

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
        signal: controller.signal,
        env: {
          GIT_TERMINAL_PROMPT: "0",
          GIT_ASKPASS: "",
          SSH_ASKPASS: "",
        },
        logger: this.logger,
      });
      clearInterval(monitor);
      await activeCheck;
      await checkSize(false);
      if (sizeCheckError !== undefined) throw sizeCheckError;
      if (observedBytes !== undefined) {
        throw new ScanFailureError({
          code: "CLONE_SIZE_EXCEEDED",
          message: `repository clone exceeded ${this.maxBytes} bytes (${observedBytes} bytes observed)`,
        });
      }
    } catch (error) {
      clearInterval(monitor);
      await activeCheck;
      if (observedBytes !== undefined) {
        throw new ScanFailureError({
          code: "CLONE_SIZE_EXCEEDED",
          message: `repository clone exceeded ${this.maxBytes} bytes (${observedBytes} bytes observed)`,
        }, { cause: error });
      }
      if (sizeCheckError !== undefined) {
        const message = sizeCheckError instanceof Error ? sizeCheckError.message : String(sizeCheckError);
        throw new ScanFailureError(
          { code: "CLONE_FAILED", message: `repository clone size check failed: ${message}` },
          { cause: sizeCheckError },
        );
      }
      if (error instanceof CommandExecutionError) {
        const code = error.reason === "timeout"
          ? "CLONE_TIMEOUT"
          : error.reason === "aborted"
            ? "SCAN_ABORTED"
            : "CLONE_FAILED";
        throw new ScanFailureError({ code, message: error.message }, { cause: error });
      }
      throw error;
    } finally {
      clearInterval(monitor);
      input.signal?.removeEventListener("abort", abort);
    }
  }
}
