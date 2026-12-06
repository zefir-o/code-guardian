import assert from "node:assert/strict";
import test from "node:test";

import {
  CommandExecutionError,
  runCommand,
  type CommandOptions,
  type CommandSpawnOptions,
} from "../../../app/dist/infrastructure/process/run-command.js";
import { silentLogger } from "../helpers/factories.js";
import { FakeChild, FakeProcessControl } from "../helpers/fake-child.js";

function options(overrides: Partial<CommandOptions> = {}): CommandOptions {
  return {
    command: "tool",
    args: ["one", "two words"],
    action: "test command",
    logger: silentLogger,
    timeoutMs: 10_000,
    ...overrides,
  };
}

function captureSpawn(child: FakeChild) {
  const calls: Array<{ command: string; args: readonly string[]; options: CommandSpawnOptions }> = [];
  return {
    calls,
    spawner(command: string, args: readonly string[], spawnOptions: CommandSpawnOptions): FakeChild {
      calls.push({ command, args, options: spawnOptions });
      return child;
    },
  };
}

test("runs without a shell, forwards exact arguments, and resolves on exit zero", async () => {
  const child = new FakeChild();
  const spawn = captureSpawn(child);
  const controller = new AbortController();
  const completion = runCommand(options({ signal: controller.signal, env: { CUSTOM: "value" } }), spawn.spawner);
  child.stdout.write("output");
  child.close(0);
  await completion;

  assert.equal(spawn.calls.length, 1);
  assert.equal(spawn.calls[0]?.command, "tool");
  assert.deepEqual(spawn.calls[0]?.args, ["one", "two words"]);
  assert.equal(spawn.calls[0]?.options.shell, false);
  assert.equal(spawn.calls[0]?.options.windowsHide, true);
  assert.equal(spawn.calls[0]?.options.detached, process.platform !== "win32");
  assert.deepEqual(spawn.calls[0]?.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(spawn.calls[0]?.options.env.CUSTOM, "value");
  controller.abort();
  assert.deepEqual(child.killSignals, []);
});

test("classifies spawn failures and retains their cause", async () => {
  const child = new FakeChild();
  const cause = new Error("executable missing");
  const completion = runCommand(options(), captureSpawn(child).spawner);
  child.failToSpawn(cause);
  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof CommandExecutionError);
    assert.equal(error.reason, "spawn");
    assert.equal(error.cause, cause);
    assert.match(error.message, /failed to start tool: executable missing/);
    return true;
  });
});

test("classifies non-zero exits and includes bounded diagnostics", async () => {
  const child = new FakeChild();
  const completion = runCommand(options(), captureSpawn(child).spawner);
  child.stderr.write("fatal diagnostic");
  child.close(7);
  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof CommandExecutionError);
    assert.equal(error.reason, "exit");
    assert.match(error.message, /test command failed \(exit 7\): fatal diagnostic/);
    return true;
  });
});

test("bounds both stdout and stderr to the final 64 KiB", async () => {
  for (const stream of ["stdout", "stderr"] as const) {
    const child = new FakeChild();
    const completion = runCommand(options(), captureSpawn(child).spawner);
    child[stream].write(`${"x".repeat(70 * 1024)}FINAL-MARKER`);
    child.close(1);
    await assert.rejects(completion, (error: unknown) => {
      assert.ok(error instanceof CommandExecutionError);
      assert.ok(error.message.endsWith("FINAL-MARKER"));
      assert.ok(error.message.length < 66 * 1024);
      assert.equal(error.message.includes("x".repeat(70 * 1024)), false);
      return true;
    });
  }
});

test("terminates on abort, removes listeners, and clears timers after close", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  const controller = new AbortController();
  const completion = runCommand(options({ signal: controller.signal }), captureSpawn(child).spawner);
  controller.abort();
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  assert.equal(child.listenerCount("close"), 1);
  child.close(null, "SIGTERM");
  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof CommandExecutionError);
    assert.equal(error.reason, "aborted");
    return true;
  });
  t.mock.timers.tick(15_000);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  assert.equal(child.listenerCount("close"), 0);
});

test("handles an already-aborted signal", async () => {
  const child = new FakeChild();
  const controller = new AbortController();
  controller.abort();
  const completion = runCommand(options({ signal: controller.signal }), captureSpawn(child).spawner);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  child.close(null, "SIGTERM");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
});

test("terminates the detached POSIX process group and escalates the whole group", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild(410);
  const processes = new FakeProcessControl("linux");
  const spawn = captureSpawn(child);
  const completion = runCommand(options({ timeoutMs: 100 }), spawn.spawner, processes);

  assert.equal(spawn.calls[0]?.options.detached, true);
  t.mock.timers.tick(100);
  assert.deepEqual(processes.kills, [{ pid: -410, signal: "SIGTERM" }]);
  assert.deepEqual(child.killSignals, []);
  t.mock.timers.tick(4_999);
  assert.deepEqual(processes.kills, [{ pid: -410, signal: "SIGTERM" }]);
  t.mock.timers.tick(1);
  assert.deepEqual(processes.kills, [
    { pid: -410, signal: "SIGTERM" },
    { pid: -410, signal: "SIGKILL" },
  ]);
  child.close(null, "SIGKILL");

  await assert.rejects(completion, { name: "CommandExecutionError", reason: "timeout" });
});

test("aborts a detached POSIX process group without an unavailable getpgid lookup", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild(410);
  const processes = new FakeProcessControl("linux");
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  assert.deepEqual(processes.kills, [{ pid: -410, signal: "SIGTERM" }]);
  assert.deepEqual(child.killSignals, []);
  t.mock.timers.tick(5_000);
  assert.deepEqual(processes.kills, [
    { pid: -410, signal: "SIGTERM" },
    { pid: -410, signal: "SIGKILL" },
  ]);
  child.close(null, "SIGKILL");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
});

test("falls back to the direct child when POSIX group signaling fails", async () => {
  const child = new FakeChild(410);
  const processes = new FakeProcessControl("linux");
  processes.killError = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  assert.deepEqual(processes.kills, [{ pid: -410, signal: "SIGTERM" }]);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  child.close(null, "SIGTERM");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
});

test("ignores an already-exited POSIX process group without killing a reused PID", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild(410);
  const processes = new FakeProcessControl("linux");
  processes.killError = Object.assign(new Error("process group missing"), { code: "ESRCH" });
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  assert.deepEqual(processes.kills, [{ pid: -410, signal: "SIGTERM" }]);
  assert.deepEqual(child.killSignals, []);
  child.close(null, "SIGTERM");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
  t.mock.timers.tick(15_000);
  assert.deepEqual(processes.kills, [{ pid: -410, signal: "SIGTERM" }]);
});

test("uses taskkill with an exact argument array to force-kill the Windows tree", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild(512);
  const treeKill = new FakeChild();
  const processes = new FakeProcessControl("win32", treeKill);
  const spawn = captureSpawn(child);
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    spawn.spawner,
    processes,
  );

  assert.equal(spawn.calls[0]?.options.detached, false);
  controller.abort();
  assert.equal(processes.spawnCalls.length, 1);
  assert.equal(processes.spawnCalls[0]?.command, "taskkill");
  assert.deepEqual(processes.spawnCalls[0]?.args, ["/PID", "512", "/T", "/F"]);
  assert.equal(processes.spawnCalls[0]?.options.shell, false);
  assert.equal(processes.spawnCalls[0]?.options.windowsHide, true);
  assert.equal(processes.spawnCalls[0]?.options.detached, false);
  assert.deepEqual(child.killSignals, []);

  treeKill.close(0);
  child.close(null, "SIGTERM");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
  t.mock.timers.tick(15_000);
  assert.deepEqual(child.killSignals, []);
  assert.equal(treeKill.listenerCount("close"), 0);
});

test("falls back to a direct kill when Windows taskkill emits a spawn error", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild(512);
  const treeKill = new FakeChild();
  const processes = new FakeProcessControl("win32", treeKill);
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  treeKill.failToSpawn(new Error("taskkill missing"));
  assert.deepEqual(child.killSignals, ["SIGKILL"]);
  child.close(null, "SIGKILL");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
  t.mock.timers.tick(15_000);
  assert.deepEqual(child.killSignals, ["SIGKILL"]);
});

test("falls back to a direct kill when Windows taskkill exits unsuccessfully", async () => {
  const child = new FakeChild(512);
  const treeKill = new FakeChild();
  const processes = new FakeProcessControl("win32", treeKill);
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  treeKill.close(1);
  assert.deepEqual(child.killSignals, ["SIGKILL"]);
  child.close(null, "SIGKILL");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
});

test("retains direct termination and escalation when Windows taskkill cannot start", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild(512);
  const processes = new FakeProcessControl("win32");
  processes.spawnError = new Error("taskkill spawn failed");
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(5_000);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
});

test("uses direct termination when the child PID is unavailable", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  const processes = new FakeProcessControl("win32");
  const controller = new AbortController();
  const completion = runCommand(
    options({ signal: controller.signal }),
    captureSpawn(child).spawner,
    processes,
  );

  controller.abort();
  assert.equal(processes.spawnCalls.length, 0);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(5_000);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");
  await assert.rejects(completion, { name: "CommandExecutionError", reason: "aborted" });
});
