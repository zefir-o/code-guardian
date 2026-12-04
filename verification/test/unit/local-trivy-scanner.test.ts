import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
  CommandExecutionError,
  runCommand,
  type CommandFailureReason,
  type CommandOptions,
  type CommandRunner,
} from "../../../app/dist/infrastructure/process/run-command.js";
import { LocalTrivyScanner, TRIVY_TIMEOUT_MS } from "../../../app/dist/infrastructure/scanner/local-trivy-scanner.js";
import { ScanFailureError } from "../../../app/dist/service/errors.js";
import { silentLogger } from "../helpers/factories.js";
import { FakeChild } from "../helpers/fake-child.js";
import { temporaryDirectory } from "../helpers/temporary-directory.js";

function scanInput(directory: string) {
  return {
    scanId: "scan-1",
    sourceDir: join(directory, "source path"),
    reportPath: join(directory, "report.json"),
  };
}

test("uses exact local Trivy arguments and accepts a produced report file", async (t) => {
  const directory = await temporaryDirectory(t, "code-guardian-local-test-");
  const input = scanInput(directory);
  let received: CommandOptions | undefined;
  const runner: CommandRunner = async (options) => {
    received = options;
    await writeFile(input.reportPath, "{}");
  };
  await new LocalTrivyScanner(silentLogger, "custom-trivy", TRIVY_TIMEOUT_MS, runner).scan(input);

  assert.ok(received);
  assert.equal(received.command, "custom-trivy");
  assert.deepEqual(received.args, [
    "fs", "--parallel", "1", "--scanners", "vuln", "--list-all-pkgs=false",
    "--format", "json", "--output", input.reportPath, input.sourceDir,
  ]);
  assert.equal(received.timeoutMs, 900_000);
  assert.equal(received.scanId, "scan-1");
});

test("rejects missing and non-file report output", async (t) => {
  for (const output of ["missing", "directory"] as const) {
    const directory = await temporaryDirectory(t, "code-guardian-local-test-");
    const input = scanInput(directory);
    if (output === "directory") await mkdir(input.reportPath);
    const runner: CommandRunner = async () => {};
    await assert.rejects(
      new LocalTrivyScanner(silentLogger, "trivy", 100, runner).scan(input),
      output === "missing" ? { code: "ENOENT" } : /Trivy did not produce a JSON report file/,
    );
  }
});

test("maps local command failures to scanner failure codes", async () => {
  const cases: Array<[CommandFailureReason, string]> = [
    ["timeout", "SCAN_TIMEOUT"],
    ["aborted", "SCAN_ABORTED"],
    ["spawn", "SCAN_FAILED"],
    ["exit", "SCAN_FAILED"],
  ];
  for (const [reason, code] of cases) {
    const runner: CommandRunner = async () => { throw new CommandExecutionError("trivy failed", reason); };
    await assert.rejects(
      new LocalTrivyScanner(silentLogger, "trivy", 100, runner).scan(scanInput("unused")),
      (error: unknown) => {
        assert.ok(error instanceof ScanFailureError);
        assert.equal(error.failure.code, code);
        assert.equal(error.failure.message, "trivy failed");
        return true;
      },
    );
  }
});

test("rethrows non-command scanner errors unchanged", async () => {
  const cause = new Error("stat failed");
  const runner: CommandRunner = async () => { throw cause; };
  await assert.rejects(
    new LocalTrivyScanner(silentLogger, "trivy", 100, runner).scan(scanInput("unused")),
    cause,
  );
});

test("terminates a hung local scan at fifteen minutes using fake time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const directory = await temporaryDirectory(t, "code-guardian-local-test-");
  const child = new FakeChild();
  const runner: CommandRunner = (options) => runCommand(options, () => child);
  const completion = new LocalTrivyScanner(silentLogger, "trivy", TRIVY_TIMEOUT_MS, runner)
    .scan(scanInput(directory));

  t.mock.timers.tick(TRIVY_TIMEOUT_MS - 1);
  assert.deepEqual(child.killSignals, []);
  t.mock.timers.tick(1);
  assert.deepEqual(child.killSignals, ["SIGTERM"]);
  t.mock.timers.tick(5_000);
  assert.deepEqual(child.killSignals, ["SIGTERM", "SIGKILL"]);
  child.close(null, "SIGKILL");

  await assert.rejects(completion, (error: unknown) => {
    assert.ok(error instanceof ScanFailureError);
    assert.equal(error.failure.code, "SCAN_TIMEOUT");
    assert.match(error.failure.message, /timed out after 900000 ms/);
    return true;
  });
  assert.equal(child.listenerCount("close"), 0);
});
