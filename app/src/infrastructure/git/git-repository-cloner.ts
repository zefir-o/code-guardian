import { lstat, opendir } from "node:fs/promises";
import { join } from "node:path";
import { ScanFailureError } from "../../service/errors.js";
import type { Logger } from "../../service/ports/logger.js";
import type { CloneRepositoryInput, RepositoryCloner } from "../../service/ports/repository-cloner.js";
import { CommandExecutionError, runCommand, type CommandRunner } from "../process/run-command.js";

export const CLONE_TIMEOUT_MS = 5 * 60 * 1000;
export const CLONE_MAX_BYTES = 1024 * 1024 * 1024;
export const CLONE_MAX_WALK_ENTRIES = 1_000_000;
export const CLONE_MAX_PENDING_DIRECTORIES = 1_024;
const CLONE_SIZE_CHECK_INTERVAL_MS = 1_000;

export interface DirectorySizeOptions {
  signal: AbortSignal;
  maxBytes: number;
  maxEntries: number;
  maxPendingDirectories: number;
}

export interface DirectoryEntry {
  readonly name: string;
  isDirectory(): boolean;
}

export type DirectoryOpener = (
  path: string,
  signal: AbortSignal,
) => Promise<AsyncIterable<DirectoryEntry>>;

export type FileSizeReader = (path: string, signal: AbortSignal) => Promise<number>;
export type DirectorySizeReader = (path: string, options: DirectorySizeOptions) => Promise<number>;

const openDirectory: DirectoryOpener = (path) => opendir(path);
const readFileSize: FileSizeReader = async (path) => (await lstat(path)).size;

function errorCode(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function closeLateDirectory(directory: AsyncIterable<DirectoryEntry>): Promise<void> {
  const iterator = directory[Symbol.asyncIterator]();
  return Promise.resolve(iterator.return?.()).then(() => undefined);
}

function waitForAbort<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  onLateValue?: (value: T) => Promise<void>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();

    void operation.then(
      (value) => {
        if (settled) {
          if (onLateValue) {
            try {
              void onLateValue(value).catch(() => undefined);
            } catch {
              // Best-effort late resource cleanup must not create an unhandled rejection.
            }
          }
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export async function directorySize(
  path: string,
  options: DirectorySizeOptions,
  open: DirectoryOpener = openDirectory,
  fileSize: FileSizeReader = readFileSize,
): Promise<number> {
  let bytes = 0;
  let entries = 0;
  const pending = [path];
  while (pending.length > 0) {
    options.signal.throwIfAborted();
    const current = pending.pop();
    if (!current) break;
    const directory = await waitForAbort(open(current, options.signal), options.signal, closeLateDirectory);
    const iterator = directory[Symbol.asyncIterator]();
    let exhausted = false;
    try {
      while (true) {
        options.signal.throwIfAborted();
        const result = await waitForAbort(iterator.next(), options.signal);
        options.signal.throwIfAborted();
        if (result.done) {
          exhausted = true;
          break;
        }
        const entry = result.value;
        entries += 1;
        if (entries > options.maxEntries) {
          throw new ScanFailureError({
            code: "CLONE_FAILED",
            message: `repository clone size check exceeded ${options.maxEntries} directory entries`,
          });
        }

        const entryPath = join(current, entry.name);
        if (entry.isDirectory()) {
          if (pending.length >= options.maxPendingDirectories) {
            throw new ScanFailureError({
              code: "CLONE_FAILED",
              message: `repository clone size check exceeded ${options.maxPendingDirectories} queued directories`,
            });
          }
          pending.push(entryPath);
          continue;
        }

        bytes += await waitForAbort(fileSize(entryPath, options.signal), options.signal);
        options.signal.throwIfAborted();
        if (bytes > options.maxBytes) return bytes;
      }
    } finally {
      if (!exhausted) {
        const closing = iterator.return?.();
        if (closing) await waitForAbort(closing, options.signal);
      }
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
    private readonly maxWalkEntries = CLONE_MAX_WALK_ENTRIES,
    private readonly maxPendingDirectories = CLONE_MAX_PENDING_DIRECTORIES,
  ) {}

  async clone(input: CloneRepositoryInput): Promise<void> {
    const controller = new AbortController();
    let observedBytes: number | undefined;
    let sizeCheckError: unknown;
    let cancellation: "external" | "deadline" | "failure" | "size" | undefined;

    const cancel = (cause: NonNullable<typeof cancellation>, reason?: unknown): void => {
      if (cancellation === undefined) cancellation = cause;
      if (!controller.signal.aborted) controller.abort(reason);
    };
    const abort = (): void => cancel("external", input.signal?.reason);
    if (input.signal?.aborted) abort();
    else input.signal?.addEventListener("abort", abort, { once: true });

    const deadline = setTimeout(() => {
      cancel("deadline", new Error(`repository clone timed out after ${this.timeoutMs} ms`));
    }, this.timeoutMs);
    deadline.unref();

    const checkSize = async (allowMissing: boolean): Promise<void> => {
      if (controller.signal.aborted) return;
      try {
        const bytes = await this.readDirectorySize(input.destination, {
          signal: controller.signal,
          maxBytes: this.maxBytes,
          maxEntries: this.maxWalkEntries,
          maxPendingDirectories: this.maxPendingDirectories,
        });
        if (bytes > this.maxBytes) {
          if (observedBytes === undefined) {
            this.logger.warn("repository clone size limit exceeded", {
              scanId: input.scanId,
              observedBytes: bytes,
              limitBytes: this.maxBytes,
            });
          }
          observedBytes = bytes;
          cancel("size");
        }
      } catch (error) {
        if (allowMissing && errorCode(error) === "ENOENT") return;
        if (controller.signal.aborted) return;
        sizeCheckError = error;
        cancel("failure", error);
      }
    };

    let activeCheck: Promise<void> | undefined;
    const monitor = setInterval(() => {
      if (activeCheck || controller.signal.aborted) return;
      activeCheck = checkSize(true).finally(() => { activeCheck = undefined; });
    }, this.sizeCheckIntervalMs);
    monitor.unref();

    const sizeExceeded = (bytes: number, cause?: unknown): ScanFailureError => new ScanFailureError({
      code: "CLONE_SIZE_EXCEEDED",
      message: `repository clone exceeded ${this.maxBytes} bytes (${bytes} bytes observed)`,
    }, cause === undefined ? undefined : { cause });

    try {
      if (input.signal?.aborted) {
        throw new CommandExecutionError("repository clone aborted", "aborted");
      }
      await this.commandRunner({
        command: "git",
        args: [
          "-c",
          "credential.helper=",
          "-c",
          "core.askPass=",
          "-c",
          "pack.threads=1",
          "-c",
          "pack.window=1",
          "-c",
          "pack.windowMemory=1m",
          "-c",
          "pack.deltaCacheSize=1m",
          "-c",
          "core.packedGitLimit=8m",
          "-c",
          "core.packedGitWindowSize=4k",
          "-c",
          "core.deltaBaseCacheLimit=1m",
          "-c",
          "core.bigFileThreshold=1m",
          "-c",
          "checkout.workers=1",
          "clone",
          "--depth",
          "1",
          "--single-branch",
          "--no-tags",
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

      if (observedBytes !== undefined) throw sizeExceeded(observedBytes);
      if (sizeCheckError !== undefined) throw sizeCheckError;
      if (cancellation === "deadline") {
        throw new CommandExecutionError(`repository clone timed out after ${this.timeoutMs} ms`, "timeout");
      }
      if (cancellation === "external") throw new CommandExecutionError("repository clone aborted", "aborted");
    } catch (error) {
      clearInterval(monitor);
      cancel("failure", error);
      await activeCheck;

      if (observedBytes !== undefined) throw sizeExceeded(observedBytes, error);
      if (cancellation === "deadline") {
        throw new ScanFailureError({
          code: "CLONE_TIMEOUT",
          message: `repository clone timed out after ${this.timeoutMs} ms`,
        }, { cause: error });
      }
      if (cancellation === "external") {
        throw new ScanFailureError({ code: "SCAN_ABORTED", message: "repository clone aborted" }, { cause: error });
      }
      if (sizeCheckError !== undefined) {
        throw new ScanFailureError(
          { code: "CLONE_FAILED", message: `repository clone size check failed: ${errorMessage(sizeCheckError)}` },
          { cause: sizeCheckError },
        );
      }
      if (error instanceof ScanFailureError) throw error;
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
      clearTimeout(deadline);
      input.signal?.removeEventListener("abort", abort);
    }
  }
}
