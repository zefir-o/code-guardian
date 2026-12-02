import { mkdir, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const MINIMUM_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export interface ScanWorkspace {
  root: string;
  cloneDir: string;
  reportPath: string;
}

export function workspacePaths(scanId: string): ScanWorkspace {
  const root = join(tmpdir(), "code-guardian", scanId);
  return { root, cloneDir: join(root, "repository"), reportPath: join(root, "report.json") };
}

export async function createWorkspace(scanId: string): Promise<ScanWorkspace> {
  const workspace = workspacePaths(scanId);
  await mkdir(workspace.root, { recursive: true });
  return workspace;
}

export async function ensureDiskSpace(
  directory: string,
  requiredBytes = MINIMUM_FREE_BYTES,
): Promise<void> {
  const stats = await statfs(directory);
  const available = Number(stats.bavail) * Number(stats.bsize);
  if (available < requiredBytes) {
    throw new Error(
      `insufficient disk space before cloning: ${available} bytes available, ${requiredBytes} required`,
    );
  }
}
