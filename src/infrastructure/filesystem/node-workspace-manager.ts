import { mkdir, rm, statfs } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ScanWorkspace, WorkspaceManager } from "../../service/ports/workspace-manager.js";

export const MINIMUM_FREE_BYTES = 2 * 1024 * 1024 * 1024;

export class NodeWorkspaceManager implements WorkspaceManager {
  constructor(private readonly minimumFreeBytes = MINIMUM_FREE_BYTES) {}

  async prepare(scanId: string): Promise<ScanWorkspace> {
    const root = join(tmpdir(), "code-guardian", scanId);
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

  async cleanup(workspace: ScanWorkspace): Promise<void> {
    await rm(workspace.root, { recursive: true, force: true });
  }
}
