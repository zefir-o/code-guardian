import assert from "node:assert/strict";
import test from "node:test";

import {
  CLONE_MAX_BYTES,
  CLONE_TIMEOUT_MS,
  GitRepositoryCloner,
} from "../../../app/dist/infrastructure/git/git-repository-cloner.js";
import {
  CommandExecutionError,
  runCommand,
  type CommandFailureReason,
  type CommandOptions,
  type CommandRunner,
} from "../../../app/dist/infrastructure/process/run-command.js";
import { ScanFailureError } from "../../../app/dist/service/errors.js";
import { silentLogger } from "../helpers/factories.js";
import { FakeChild } from "../helpers/fake-child.js";

const input = {
  scanId: "scan-1",
  repositoryUrl: "https://github.com/owner/repo;not-a-shell-command",
  destination: "C:\\temporary path\\clone",
};

test("uses safe arguments, non-interactive Git configuration, and the five-minute default", async () => {
  let received: CommandOptions | undefined;
  const runner: CommandRunner = async (options) => { received = options; };
  await new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    runner,
    async () => 0,
  ).clone(input);

  assert.ok(received);
  assert.equal(received.command, "git");
  assert.deepEqual(received.args, [
    "-c", "credential.helper=",
    "-c", "core.askPass=",
    "clone", "--depth", "1", "--single-branch", "--",
    input.repositoryUrl,
    input.destination,
  ]);
  assert.equal(received.timeoutMs, 300_000);
  assert.equal(received.scanId, "scan-1");
  assert.deepEqual(received.env, { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" });
});

test("maps command reasons to stable clone failure codes", async () => {
  const cases: Array<[CommandFailureReason, string]> = [
    ["timeout", "CLONE_TIMEOUT"],
    ["aborted", "SCAN_ABORTED"],
    ["spawn", "CLONE_FAILED"],
    ["exit", "CLONE_FAILED"],
  ];
  for (const [reason, code] of cases) {
    const runner: CommandRunner = async () => {
      throw new CommandExecutionError("clone command failed", reason);
    };
    await assert.rejects(
      new GitRepositoryCloner(silentLogger, 100, CLONE_MAX_BYTES, runner).clone(input),
      (error: unknown) => {
        assert.ok(error instanceof ScanFailureError);
        assert.equal(error.failure.code, code);
        assert.equal(error.failure.message, "clone command failed");
        return true;
      },
    );
  }
});

test("rethrows non-command clone errors unchanged", async () => {
  const cause = new Error("unexpected");
  const runner: CommandRunner = async () => { throw cause; };
  await assert.rejects(
    new GitRepositoryCloner(silentLogger, 100, CLONE_MAX_BYTES, runner).clone(input),
    cause,
  );
});

test("rejects a completed clone whose on-disk size exceeds the cap", async () => {
  const runner: CommandRunner = async () => {};
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    100,
    runner,
    async () => 101,
  );
  await assert.rejects(cloner.clone(input), (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "CLONE_SIZE_EXCEEDED");
    assert.match(error.failure.message, /exceeded 100 bytes \(101 bytes observed\)/);
    return true;
  });
});

test("aborts an active clone when a size sample exceeds the cap", async () => {
  const runner: CommandRunner = async ({ signal }) => new Promise<void>((_resolve, reject) => {
    const fallback = setTimeout(() => reject(new Error("size monitor did not abort the clone")), 1_000);
    signal?.addEventListener("abort", () => {
      clearTimeout(fallback);
      reject(new CommandExecutionError("repository clone aborted", "aborted"));
    }, { once: true });
  });
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    100,
    runner,
    async () => 101,
    1,
  );
  await assert.rejects(cloner.clone(input), (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "CLONE_SIZE_EXCEEDED");
    return true;
  });
});

test("accepts a completed clone exactly at the size cap", async () => {
  const runner: CommandRunner = async () => {};
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    100,
    runner,
    async () => 100,
  );
  await assert.doesNotReject(cloner.clone(input));
});

test("terminates and escalates a hung clone using fake time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  const runner: CommandRunner = (options) => runCommand(options, () => child);
  const completion = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    runner,
  ).clone(input);

  t.mock.timers.tick(CLONE_TIMEOUT_MS - 1);
  assert.deepEqual(child.killSignals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(4_999);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(1);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");

  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "CLONE_TIMEOUT");
    assert.match(error.failure.message, /timed out after 300000 ms/);
    return true;
  });
  assert.equal(child.listenerCount("close"), 0);
});
