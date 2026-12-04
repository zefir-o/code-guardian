import assert from "node:assert/strict";
import test from "node:test";

import {
  CommandExecutionError,
  runCommand,
  type CommandOptions,
  type CommandRunner,
} from "../../../app/dist/infrastructure/process/run-command.js";
import { TRIVY_TIMEOUT_MS } from "../../../app/dist/infrastructure/scanner/local-trivy-scanner.js";
import type { ServerLease, TrivyServerPool } from "../../../app/dist/infrastructure/scanner/server-pool.js";
import { ServerTrivyScanner } from "../../../app/dist/infrastructure/scanner/server-trivy-scanner.js";
import { ScanFailureError } from "../../../app/dist/service/errors.js";
import { silentLogger } from "../helpers/factories.js";
import { FakeChild } from "../helpers/fake-child.js";

const input = { scanId: "scan-1", sourceDir: "source path", reportPath: "report.json" };

function poolWith(acquire: TrivyServerPool["acquire"]): TrivyServerPool {
  return { acquire } as unknown as TrivyServerPool;
}

function leaseWith(release: () => void, url = "http://selected:4954"): ServerLease {
  return { url, release };
}

test("uses the selected server and token without putting the token in arguments", async () => {
  let releases = 0;
  let received: CommandOptions | undefined;
  const pool = poolWith(async () => leaseWith(() => { releases += 1; }));
  const runner: CommandRunner = async (options) => { received = options; };
  await new ServerTrivyScanner(pool, silentLogger, "secret-token", "custom-trivy", 100, runner).scan(input);

  assert.ok(received);
  assert.equal(received.command, "custom-trivy");
  assert.deepEqual(received.args, [
    "fs", "--server", "http://selected:4954", "--format", "json", "--output",
    "report.json", "source path",
  ]);
  assert.deepEqual(received.env, { TRIVY_TOKEN: "secret-token" });
  assert.equal(received.args.includes("secret-token"), false);
  assert.equal(releases, 1);
});

test("omits token environment when no token is configured", async () => {
  let received: CommandOptions | undefined;
  const pool = poolWith(async () => leaseWith(() => {}));
  const runner: CommandRunner = async (options) => { received = options; };
  await new ServerTrivyScanner(pool, silentLogger, undefined, "trivy", 100, runner).scan(input);
  assert.equal(received?.env, undefined);
});

test("propagates acquisition failure without invoking a command", async () => {
  const cause = new Error("no healthy server");
  let commands = 0;
  const runner: CommandRunner = async () => { commands += 1; };
  await assert.rejects(
    new ServerTrivyScanner(poolWith(async () => { throw cause; }), silentLogger, undefined, "trivy", 100, runner)
      .scan(input),
    cause,
  );
  assert.equal(commands, 0);
});

test("releases the lease exactly once when the command fails", async () => {
  let releases = 0;
  const pool = poolWith(async () => leaseWith(() => { releases += 1; }));
  const runner: CommandRunner = async () => {
    throw new CommandExecutionError("server scan failed", "exit");
  };
  await assert.rejects(
    new ServerTrivyScanner(pool, silentLogger, undefined, "trivy", 100, runner).scan(input),
    (error: unknown) => {
      assert.ok(error instanceof ScanFailureError);
      assert.equal(error.failure.code, "SCAN_FAILED");
      return true;
    },
  );
  assert.equal(releases, 1);
});

test("times out, terminates, and releases the server lease exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new FakeChild();
  let releases = 0;
  const pool = poolWith(async () => leaseWith(() => { releases += 1; }));
  const runner: CommandRunner = (options) => runCommand(options, () => child);
  const completion = new ServerTrivyScanner(
    pool, silentLogger, "token", "trivy", TRIVY_TIMEOUT_MS, runner,
  ).scan(input);
  await Promise.resolve();

  t.mock.timers.tick(TRIVY_TIMEOUT_MS);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(5_000);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");
  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "SCAN_TIMEOUT");
    return true;
  });
  assert.equal(releases, 1);
});
