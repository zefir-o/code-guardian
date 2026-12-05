import assert from "node:assert/strict";
import test from "node:test";

import {
  CLONE_MAX_BYTES,
  CLONE_MAX_PENDING_DIRECTORIES,
  CLONE_MAX_WALK_ENTRIES,
  CLONE_TIMEOUT_MS,
  GitRepositoryCloner,
  directorySize,
  type DirectoryEntry,
  type DirectoryOpener,
  type DirectorySizeOptions,
} from "../../../app/dist/infrastructure/git/git-repository-cloner.js";
import {
  CommandExecutionError,
  runCommand,
  type CommandFailureReason,
  type CommandOptions,
  type CommandRunner,
} from "../../../app/dist/infrastructure/process/run-command.js";
import { ScanFailureError } from "../../../app/dist/service/errors.js";
import { deferred, silentLogger } from "../helpers/factories.js";
import { FakeChild } from "../helpers/fake-child.js";

const input = {
  scanId: "scan-1",
  repositoryUrl: "https://github.com/owner/repo;not-a-shell-command",
  destination: "C:\\temporary path\\clone",
};

test("uses safe arguments, non-interactive Git configuration, and the five-minute default", async () => {
  let received: CommandOptions | undefined;
  let sizeOptions: DirectorySizeOptions | undefined;
  const runner: CommandRunner = async (options) => { received = options; };
  await new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    runner,
    async (_path, options) => { sizeOptions = options; return 0; },
  ).clone(input);

  assert.ok(received);
  assert.equal(received.command, "git");
  assert.deepEqual(received.args, [
    "-c", "credential.helper=",
    "-c", "core.askPass=",
    "-c", "pack.threads=1",
    "-c", "pack.window=1",
    "-c", "pack.windowMemory=1m",
    "-c", "pack.deltaCacheSize=1m",
    "-c", "core.packedGitLimit=8m",
    "-c", "core.packedGitWindowSize=4k",
    "-c", "core.deltaBaseCacheLimit=1m",
    "-c", "core.bigFileThreshold=1m",
    "-c", "checkout.workers=1",
    "clone", "--depth", "1", "--single-branch", "--no-tags", "--",
    input.repositoryUrl,
    input.destination,
  ]);
  assert.equal(received.timeoutMs, 300_000);
  assert.equal(received.scanId, "scan-1");
  assert.deepEqual(received.env, { GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", SSH_ASKPASS: "" });
  assert.ok(sizeOptions);
  assert.equal(sizeOptions.signal, received.signal);
  assert.equal(sizeOptions.maxBytes, CLONE_MAX_BYTES);
  assert.equal(sizeOptions.maxEntries, CLONE_MAX_WALK_ENTRIES);
  assert.equal(sizeOptions.maxPendingDirectories, CLONE_MAX_PENDING_DIRECTORIES);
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

test("preserves an external abort when Git termination settles after the deadline", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  const external = new AbortController();
  const runner: CommandRunner = (options) => runCommand(options, () => child);
  const completion = new GitRepositoryCloner(
    silentLogger,
    1_000,
    CLONE_MAX_BYTES,
    runner,
  ).clone({ ...input, signal: external.signal });

  t.mock.timers.tick(900);
  external.abort();
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(100);
  t.mock.timers.tick(5_000);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");

  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "SCAN_ABORTED");
    return true;
  });
});

test("maps an active final size-walk failure to a stable clone failure", async () => {
  const cause = new Error("filesystem read failed");
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    async () => {},
    async () => { throw cause; },
  );

  await assert.rejects(cloner.clone(input), (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "CLONE_FAILED");
    assert.match(error.failure.message, /size check failed: filesystem read failed/);
    assert.equal(error.cause, cause);
    return true;
  });
});

test("propagates external abort to an active command and never-resolving abort-aware walk", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const external = new AbortController();
  const abortCause = new Error("scan cancelled");
  let commandSignal: AbortSignal | undefined;
  let walkSignal: AbortSignal | undefined;
  let walkFinished = false;
  const runner: CommandRunner = async ({ signal }) => {
    commandSignal = signal;
    return new Promise<void>((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  };
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    runner,
    async (_path, { signal }) => {
      walkSignal = signal;
      return new Promise<number>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }).finally(() => { walkFinished = true; });
    },
    1,
  );

  const completion = cloner.clone({ ...input, signal: external.signal });
  t.mock.timers.tick(1);
  assert.ok(commandSignal);
  assert.ok(walkSignal);
  assert.equal(walkSignal, commandSignal);
  external.abort(abortCause);

  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "SCAN_ABORTED");
    assert.equal(error.cause, abortCause);
    return true;
  });
  assert.equal(commandSignal.aborted, true);
  assert.equal(walkSignal.aborted, true);
  assert.equal(walkFinished, true);
});

test("applies the clone deadline to a stalled final walk and completes cancellation", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const walkStarted = deferred<void>();
  let walkSignal: AbortSignal | undefined;
  let walkFinished = false;
  const cloner = new GitRepositoryCloner(
    silentLogger,
    100,
    CLONE_MAX_BYTES,
    async () => {},
    async (_path, { signal }) => {
      walkSignal = signal;
      walkStarted.resolve();
      return new Promise<number>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }).finally(() => { walkFinished = true; });
    },
  );

  const completion = cloner.clone(input);
  await walkStarted.promise;
  t.mock.timers.tick(99);
  assert.equal(walkSignal?.aborted, false);
  t.mock.timers.tick(1);

  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "CLONE_TIMEOUT");
    assert.match(error.failure.message, /timed out after 100 ms/);
    return true;
  });
  assert.equal(walkSignal?.aborted, true);
  assert.equal(walkFinished, true);
});

test("does not start a command or walk for an already-aborted scan", async () => {
  const external = new AbortController();
  external.abort();
  let commandCalls = 0;
  let walkCalls = 0;
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    async () => { commandCalls += 1; },
    async () => { walkCalls += 1; return 0; },
  );

  await assert.rejects(cloner.clone({ ...input, signal: external.signal }), (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "SCAN_ABORTED");
    return true;
  });
  assert.equal(commandCalls, 0);
  assert.equal(walkCalls, 0);
});

test("bounds wide-tree traversal with a stable failure before iterating more entries", async () => {
  const entries: DirectoryEntry[] = ["one", "two", "three"].map((name) => ({
    name,
    isDirectory: () => true,
  }));
  const opened: string[] = [];
  const open: DirectoryOpener = async (path) => {
    opened.push(path);
    return (async function* (): AsyncGenerator<DirectoryEntry> {
      yield* entries;
    })();
  };

  await assert.rejects(
    directorySize(
      "root",
      { signal: new AbortController().signal, maxBytes: 100, maxEntries: 2, maxPendingDirectories: 10 },
      open,
      async () => 1,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ScanFailureError);
      assert.equal(error.failure.code, "CLONE_FAILED");
      assert.match(error.failure.message, /exceeded 2 directory entries/);
      return true;
    },
  );
  assert.deepEqual(opened, ["root"]);
});

test("bounds queued directories independently of the total entry budget", async () => {
  const entries: DirectoryEntry[] = ["one", "two", "three"].map((name) => ({
    name,
    isDirectory: () => true,
  }));
  const open: DirectoryOpener = async () => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<DirectoryEntry> {
      yield* entries;
    },
  });

  await assert.rejects(
    directorySize(
      "root",
      { signal: new AbortController().signal, maxBytes: 100, maxEntries: 10, maxPendingDirectories: 2 },
      open,
      async () => 1,
    ),
    (error: unknown) => {
      assert.ok(error instanceof ScanFailureError);
      assert.equal(error.failure.code, "CLONE_FAILED");
      assert.match(error.failure.message, /exceeded 2 queued directories/);
      return true;
    },
  );
});

test("stops filesystem iteration after abort and closes the active iterator", async () => {
  const controller = new AbortController();
  let yielded = 0;
  let closed = 0;
  const open: DirectoryOpener = async () => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<DirectoryEntry> {
      try {
        for (const name of ["first", "second"]) {
          yielded += 1;
          yield { name, isDirectory: () => false };
        }
      } finally {
        closed += 1;
      }
    },
  });

  await assert.rejects(
    directorySize(
      "root",
      { signal: controller.signal, maxBytes: 100, maxEntries: 10, maxPendingDirectories: 10 },
      open,
      async () => {
        controller.abort();
        return 1;
      },
    ),
    { name: "AbortError" },
  );
  assert.equal(yielded, 1);
  assert.equal(closed, 1);
});

test("unblocks a non-cooperative stalled open on abort and closes a late directory", async () => {
  const controller = new AbortController();
  const opened = deferred<AsyncIterable<DirectoryEntry>>();
  const lateClosed = deferred<void>();
  let closed = 0;
  const walking = directorySize(
    "root",
    { signal: controller.signal, maxBytes: 100, maxEntries: 10, maxPendingDirectories: 10 },
    () => opened.promise,
    async () => 1,
  );
  controller.abort();
  await assert.rejects(walking, { name: "AbortError" });

  opened.resolve({
    [Symbol.asyncIterator](): AsyncIterator<DirectoryEntry> {
      return {
        next: async () => ({ done: true, value: undefined }),
        return: async () => {
          closed += 1;
          lateClosed.resolve();
          return { done: true, value: undefined };
        },
      };
    },
  });
  await lateClosed.promise;
  assert.equal(closed, 1);
});

test("unblocks a non-cooperative stalled stat without iterating again", async () => {
  const controller = new AbortController();
  const statStarted = deferred<void>();
  let nextCalls = 0;
  let closed = 0;
  const open: DirectoryOpener = async () => ({
    [Symbol.asyncIterator](): AsyncIterator<DirectoryEntry> {
      return {
        next: async () => {
          nextCalls += 1;
          if (nextCalls === 1) return { done: false, value: { name: "file", isDirectory: () => false } };
          return new Promise<IteratorResult<DirectoryEntry>>(() => {});
        },
        return: async () => {
          closed += 1;
          return { done: true, value: undefined };
        },
      };
    },
  });
  const walking = directorySize(
    "root",
    { signal: controller.signal, maxBytes: 100, maxEntries: 10, maxPendingDirectories: 10 },
    open,
    async () => {
      statStarted.resolve();
      return new Promise<number>(() => {});
    },
  );
  await statStarted.promise;
  assert.equal(nextCalls, 1);
  controller.abort();

  await assert.rejects(walking, { name: "AbortError" });
  assert.equal(nextCalls, 1);
  assert.equal(closed, 1);
});

test("unblocks a non-cooperative stalled directory read and closes the iterator", async () => {
  const controller = new AbortController();
  let closed = 0;
  const open: DirectoryOpener = async () => ({
    [Symbol.asyncIterator](): AsyncIterator<DirectoryEntry> {
      return {
        next: async () => new Promise<IteratorResult<DirectoryEntry>>(() => {}),
        return: async () => {
          closed += 1;
          return { done: true, value: undefined };
        },
      };
    },
  });
  const walking = directorySize(
    "root",
    { signal: controller.signal, maxBytes: 100, maxEntries: 10, maxPendingDirectories: 10 },
    open,
    async () => 1,
  );
  await Promise.resolve();
  await Promise.resolve();
  controller.abort();

  await assert.rejects(walking, { name: "AbortError" });
  assert.equal(closed, 1);
});

test("returns as soon as observed bytes exceed the cap without visiting later entries", async () => {
  let yielded = 0;
  const open: DirectoryOpener = async () => ({
    async *[Symbol.asyncIterator](): AsyncGenerator<DirectoryEntry> {
      for (const name of ["first", "second"]) {
        yielded += 1;
        yield { name, isDirectory: () => false };
      }
    },
  });

  const bytes = await directorySize(
    "root",
    { signal: new AbortController().signal, maxBytes: 100, maxEntries: 10, maxPendingDirectories: 10 },
    open,
    async () => 101,
  );
  assert.equal(bytes, 101);
  assert.equal(yielded, 1);
});

test("runs the final walk after Git and an earlier active walk so late growth is observed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const commandFinished = deferred<void>();
  const sampledWalkFinished = deferred<number>();
  let walks = 0;
  const cloner = new GitRepositoryCloner(
    silentLogger,
    CLONE_TIMEOUT_MS,
    CLONE_MAX_BYTES,
    async () => commandFinished.promise,
    async () => {
      walks += 1;
      if (walks === 1) return sampledWalkFinished.promise;
      return CLONE_MAX_BYTES + 1;
    },
    1,
  );

  const completion = cloner.clone(input);
  t.mock.timers.tick(1);
  assert.equal(walks, 1);
  commandFinished.resolve();
  await Promise.resolve();
  await Promise.resolve();
  sampledWalkFinished.resolve(CLONE_MAX_BYTES);

  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "CLONE_SIZE_EXCEEDED");
    return true;
  });
  assert.equal(walks, 2);
});
