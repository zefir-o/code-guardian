import assert from "node:assert/strict";
import test from "node:test";

import {
  CommandExecutionError,
  runCommand,
  type CommandOptions,
  type CommandSpawnOptions,
} from "../../../app/dist/infrastructure/process/run-command.js";
import { silentLogger } from "../helpers/factories.js";
import { FakeChild } from "../helpers/fake-child.js";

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
  assert.deepEqual(spawn.calls[0]?.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.equal(spawn.calls[0]?.options.env.CUSTOM, "value");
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
