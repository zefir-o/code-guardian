import { stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";

import { resolveBenchmarkDatabaseUrl } from "./database-url.js";

type StatfsReader = (path: string) => Promise<{ readonly bavail: number; readonly bsize: number }>;

export class BenchmarkStorageError extends Error {
  public constructor(readonly details: BenchmarkStorageStatus) {
    super(`Insufficient free disk space for benchmark: ${details.availableBytes} bytes available, ${details.requiredBytes} bytes required at ${details.path}`);
    this.name = "BenchmarkStorageError";
  }
}

export interface BenchmarkStorageStatus {
  readonly path: string;
  readonly availableBytes: number;
  readonly requiredBytes: number;
  readonly currentDatabaseBytes: number;
}

export async function preflightBenchmarkStorage(databaseUrl: string, maxDatabaseBytes: number, readStatfs: StatfsReader = statfs): Promise<BenchmarkStorageStatus> {
  const path = resolveBenchmarkDatabaseUrl(databaseUrl).slice("file:".length);
  const currentDatabaseBytes = await stat(path).then((info) => info.size).catch(() => 0);
  const filesystem = await readStatfs(dirname(path));
  const availableBytes = filesystem.bavail * filesystem.bsize;
  const status = {
    path,
    availableBytes,
    requiredBytes: Math.max(0, maxDatabaseBytes - currentDatabaseBytes),
    currentDatabaseBytes,
  };
  if (!Number.isSafeInteger(availableBytes) || availableBytes < status.requiredBytes) {
    throw new BenchmarkStorageError(status);
  }
  return status;
}

export function isBenchmarkStorageError(error: unknown): boolean {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof BenchmarkStorageError || code === "ENOSPC" || /ENOSPC|no space left|database or disk is full|SQLITE_FULL/i.test(message);
}
