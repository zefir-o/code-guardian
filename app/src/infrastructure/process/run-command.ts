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

export interface CommandOutput {
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
}

export interface CommandChild {
  readonly killed: boolean;
  readonly pid?: number;
  readonly stdout: CommandOutput;
  readonly stderr: CommandOutput;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "close", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface CommandSpawnOptions {
  shell: false;
  windowsHide: true;
  detached: boolean;
  env: NodeJS.ProcessEnv;
  stdio: ["ignore", "pipe", "pipe"];
}

export type CommandSpawner = (
  command: string,
  args: readonly string[],
  options: CommandSpawnOptions,
) => CommandChild;

export interface CommandProcessControl {
  readonly platform: NodeJS.Platform;
  kill(pid: number, signal: NodeJS.Signals): void;
  getProcessGroupId(pid: number): number;
  spawn: CommandSpawner;
}

export type CommandRunner = (options: CommandOptions) => Promise<void>;

const spawnProcess: CommandSpawner = (command, args, options) => spawn(command, args, options);

const nodeProcessControl: CommandProcessControl = {
  platform: process.platform,
  kill: (pid, signal) => process.kill(pid, signal),
  getProcessGroupId: (pid) => {
    const posixProcess = process as unknown as { getpgid(processId: number): number };
    return posixProcess.getpgid(pid);
  },
  spawn: spawnProcess,
};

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

function isAlreadyExited(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ESRCH";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usableProcessId(pid: number | undefined): pid is number {
  return pid !== undefined && Number.isInteger(pid) && pid > 0;
}

export async function runCommand(
  options: CommandOptions,
  spawner: CommandSpawner = spawnProcess,
  processes: CommandProcessControl = nodeProcessControl,
): Promise<void> {
  const log = options.logger;
  const metadata = { scanId: options.scanId, action: options.action, command: options.command };
  log.info("external command started", metadata);

  await new Promise<void>((resolve, reject) => {
    const child = spawner(options.command, [...options.args], {
      shell: false,
      windowsHide: true,
      detached: processes.platform !== "win32",
      env: { ...process.env, ...options.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let terminationStarted = false;
    let forceKillSent = false;
    let forceKillTimer: NodeJS.Timeout | undefined;

    const signalDirect = (signal: NodeJS.Signals): boolean => {
      try {
        child.kill(signal);
        return true;
      } catch (error) {
        if (!isAlreadyExited(error)) {
          log.warn("external command direct termination failed", {
            ...metadata,
            pid: child.pid,
            signal,
            error: errorMessage(error),
          });
        }
        return !isAlreadyExited(error);
      }
    };

    const signalPosixTree = (signal: NodeJS.Signals): boolean => {
      if (!usableProcessId(child.pid)) return signalDirect(signal);
      const pid = child.pid;
      try {
        // A detached child is its own process-group leader. Never signal our own group.
        if (processes.getProcessGroupId(0) === pid) return signalDirect(signal);
        processes.kill(-pid, signal);
        return true;
      } catch (error) {
        if (isAlreadyExited(error)) return false;
        log.warn("external command process-group termination failed; using direct child", {
          ...metadata,
          pid,
          signal,
          error: errorMessage(error),
        });
        return signalDirect(signal);
      }
    };

    const forceTerminate = (): void => {
      if (settled || forceKillSent) return;
      forceKillSent = true;
      if (processes.platform === "win32") {
        signalDirect("SIGKILL");
      } else {
        signalPosixTree("SIGKILL");
      }
    };

    const startWindowsTreeKill = (pid: number): boolean => {
      let treeKill: ReturnType<CommandSpawner>;
      try {
        treeKill = processes.spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
          shell: false,
          windowsHide: true,
          detached: false,
          env: { ...process.env, ...options.env },
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        log.warn("external command tree termination could not start; using direct child", {
          ...metadata,
          pid,
          error: errorMessage(error),
        });
        return false;
      }

      // Drain diagnostics so a noisy taskkill cannot remain blocked on a full pipe.
      treeKill.stdout.on("data", () => undefined);
      treeKill.stderr.on("data", () => undefined);
      let recoveryAttempted = false;
      const recoverDirect = (error: unknown): void => {
        if (recoveryAttempted) return;
        recoveryAttempted = true;
        log.warn("external command tree termination failed; using direct child", {
          ...metadata,
          pid,
          error: errorMessage(error),
        });
        forceTerminate();
      };
      treeKill.once("error", recoverDirect);
      treeKill.once("close", (code, signal) => {
        if (code !== 0) {
          recoverDirect(new Error(`taskkill exited with ${code ?? signal ?? "unknown"}`));
        }
      });
      return true;
    };

    const terminate = (): void => {
      if (settled || terminationStarted) return;
      terminationStarted = true;
      let shouldEscalate: boolean;
      if (processes.platform === "win32") {
        const treeKillStarted = usableProcessId(child.pid) && startWindowsTreeKill(child.pid);
        shouldEscalate = treeKillStarted || signalDirect("SIGTERM");
      } else {
        shouldEscalate = signalPosixTree("SIGTERM");
      }
      if (!shouldEscalate) return;
      forceKillTimer = setTimeout(forceTerminate, 5000);
      forceKillTimer.unref();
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
      if (settled) return;
      settled = true;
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
      if (settled) return;
      settled = true;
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
