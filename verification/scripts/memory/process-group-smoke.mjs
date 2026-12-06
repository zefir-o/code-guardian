import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { runCommand } from "/app/dist/infrastructure/process/run-command.js";

const pidFile = "/tmp/code-guardian-process-group-smoke.pids";
const logger = {
  info() {},
  warn(...args) { console.error(...args); },
};

let failure;
try {
  await runCommand({
    command: "/bin/sh",
    args: ["-c", `sleep 300 & child=$!; printf '%s %s' "$$" "$child" > "${pidFile}"; wait`],
    action: "process-group smoke test",
    timeoutMs: 200,
    logger,
  });
} catch (error) {
  failure = error;
}
assert.equal(failure?.reason, "timeout");
const [shellPid, childPid] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
assert.ok(Number.isInteger(shellPid) && shellPid > 0);
assert.ok(Number.isInteger(childPid) && childPid > 0);

for (const pid of [shellPid, childPid]) {
  const path = `/proc/${pid}/stat`;
  if (!existsSync(path)) continue;
  const state = readFileSync(path, "utf8").split(" ")[2];
  assert.equal(state, "Z", `process ${pid} remains active in state ${state}`);
}
console.log(JSON.stringify({ outcome: "passed", shellPid, childPid, timeoutReason: failure.reason }));
