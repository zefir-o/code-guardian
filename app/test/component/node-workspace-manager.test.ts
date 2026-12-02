import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  MINIMUM_FREE_BYTES,
  NodeWorkspaceManager,
} from "../../src/infrastructure/filesystem/node-workspace-manager.js";
import type { ScanWorkspace } from "../../src/service/ports/workspace-manager.js";

function scanId(): string {
  return `test-${randomUUID()}`;
}

function trackWorkspace(t: TestContext, workspace: ScanWorkspace): void {
  const manager = new NodeWorkspaceManager();
  t.after(async () => { await manager.cleanup(workspace).catch(() => undefined); });
}

test("prepares the expected workspace paths after a disk-space check", async (t) => {
  const id = scanId();
  const manager = new NodeWorkspaceManager(0);
  const workspace = await manager.prepare(id);
  trackWorkspace(t, workspace);
  assert.equal(workspace.root, join(tmpdir(), "code-guardian", id));
  assert.equal(workspace.cloneDir, join(workspace.root, "repository"));
  assert.equal(workspace.reportPath, join(workspace.root, "report.json"));
  assert.equal((await stat(workspace.root)).isDirectory(), true);
  assert.equal(MINIMUM_FREE_BYTES, 2 * 1024 * 1024 * 1024);
});

test("removes a prepared workspace after insufficient disk space", async () => {
  const id = scanId();
  const root = join(tmpdir(), "code-guardian", id);
  const manager = new NodeWorkspaceManager(Number.MAX_SAFE_INTEGER);
  await assert.rejects(manager.prepare(id), /insufficient disk space before cloning/);
  await assert.rejects(stat(root), { code: "ENOENT" });
});

test("cleans up repositories and report files", async (t) => {
  const manager = new NodeWorkspaceManager(0);
  const workspace = await manager.prepare(scanId());
  trackWorkspace(t, workspace);
  await mkdir(workspace.cloneDir);
  await writeFile(workspace.reportPath, "{}");
  await manager.cleanup(workspace);
  await assert.rejects(stat(workspace.root), { code: "ENOENT" });
  await manager.cleanup(workspace);
});

test("propagates operational preparation and cleanup errors", async (t) => {
  const manager = new NodeWorkspaceManager(0);
  await assert.rejects(manager.prepare("invalid\0id"), { code: "ERR_INVALID_ARG_VALUE" });
  const validWorkspace = await manager.prepare(scanId());
  trackWorkspace(t, validWorkspace);
  await assert.rejects(
    manager.cleanup({ ...validWorkspace, root: "invalid\0path" }),
    { code: "ERR_INVALID_ARG_VALUE" },
  );
  assert.equal((await stat(validWorkspace.root)).isDirectory(), true);
});
