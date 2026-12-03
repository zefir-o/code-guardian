import { mkdir, readdir, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScanWorkspace, WorkspaceManager } from "../../service/ports/workspace-manager.js";

export const MINIMUM_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export class NodeWorkspaceManager implements WorkspaceManager {
  constructor(
    private readonly minimumFreeBytes = MINIMUM_FREE_BYTES,
    private readonly baseRoot = join(tmpdir(), "code-guardian"),
  ) {}

  async prepare(scanId: string): Promise<ScanWorkspace> {
    const root = join(this.baseRoot, scanId);
    const workspace = { root, cloneDir: join(root, "repository"), reportPath: join(root, "report.json") };
    try {
      await mkdir(root, { recursive: true });
      const stats = await statfs(root);
      const available = Number(stats.bavail) * Number(stats.bsize);
      if (available < this.minimumFreeBytes) {
        throw new Error(
          `insufficient disk space before cloning: ${available} bytes available, ${this.minimumFreeBytes} required`,
        );
      }
      return workspace;
    } catch (error) {
      await rm(root, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  }

  async sweepOrphaned(): Promise<number> {
    let entries;
    try {
      entries = await readdir(this.baseRoot, { withFileTypes: true });
    } catch (error) {
      if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return 0;
      throw error;
    }
    for (const entry of entries) {
      await rm(join(this.baseRoot, entry.name), { recursive: true, force: true });
    }
    return entries.length;
  }

  async cleanup(workspace: ScanWorkspace): Promise<void> {
    await rm(workspace.root, { recursive: true, force: true });
  }
}
