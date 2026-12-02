import { spawn } from "node:child_process";
import type { Logger } from "../../service/ports/logger.js";

export interface CommandOptions {
  command: string;
  args: readonly string[];
  action: string;
  logger: Logger;
  scanId?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

const OUTPUT_LIMIT = 64 * 1024;

export type CommandFailureReason = "timeout" | "aborted" | "spawn" | "exit";

export class CommandExecutionError extends Error {
  constructor(
    message: string,
    readonly reason: CommandFailureReason,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CommandExecutionError";
  }
}

function appendBounded(current: string, chunk: Buffer): string {
  return (current + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
}

export async function runCommand(options: CommandOptions): Promise<void> {
  const log = options.logger;
  const metadata = { scanId: options.scanId, action: options.action, command: options.command };
  log.info("external command started", metadata);

  await new Promise<void>((resolve, reject) => {
    const child = spawn(options.command, [...options.args], {
      shell: false,
      windowsHide: true,
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const terminate = (): void => {
      if (!child.killed) {
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => child.kill("SIGKILL"), 5000);
        forceKillTimer.unref();
      }
    };
    const onAbort = (): void => {
      aborted = true;
      terminate();
    };
    const timeout = setTimeout(() => {
      timedOut = true;
      terminate();
    }, options.timeoutMs);
    timeout.unref();

    if (options.signal?.aborted) {
      onAbort();
    } else {
      options.signal?.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk);
    });
    child.once("error", (error) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
      reject(
        new CommandExecutionError(
          `failed to start ${options.command}: ${error.message}`,
          "spawn",
          { cause: error },
        ),
      );
    });
    child.once("close", (code, terminationSignal) => {
      clearTimeout(timeout);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      options.signal?.removeEventListener("abort", onAbort);
      const details = stderr.trim() || stdout.trim();
      if (timedOut) {
        reject(
          new CommandExecutionError(`${options.action} timed out after ${options.timeoutMs} ms`, "timeout"),
        );
      } else if (aborted) {
        reject(new CommandExecutionError(`${options.action} aborted`, "aborted"));
      } else if (code !== 0) {
        reject(
          new CommandExecutionError(
            `${options.action} failed (exit ${code ?? terminationSignal ?? "unknown"})${details ? `: ${details}` : ""}`,
            "exit",
          ),
        );
      } else {
        resolve();
      }
    });
  });

  log.info("external command completed", metadata);
}
