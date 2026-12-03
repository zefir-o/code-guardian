#!/usr/bin/env bash
set -euo pipefail

mode="${1:?scanner, preparation, or clone-limit mode is required}"
[[ "$mode" == "scanner" || "$mode" == "preparation" || "$mode" == "clone-limit" ]]
work=/app/data/failure-check
log="$work/service.log"
rm -rf "$work"
mkdir -p "$work"

if [[ "$mode" == "scanner" ]]; then
  mkdir -p "$work/bin"
  printf '#!/usr/bin/env sh\necho "deliberate scanner failure" >&2\nexit 42\n' >"$work/bin/trivy"
  chmod +x "$work/bin/trivy"
  export PATH="$work/bin:$PATH"
  expected_code=SCAN_FAILED
elif [[ "$mode" == "clone-limit" ]]; then
  expected_code=CLONE_SIZE_EXCEEDED
else
  expected_code=WORKSPACE_PREPARATION_FAILED
fi

node /app/node_modules/prisma/build/index.js migrate deploy >/dev/null
node /app/dist/index.js >"$log" 2>&1 &
service_pid=$!
cleanup_service() {
  if kill -0 "$service_pid" 2>/dev/null; then
    kill -TERM "$service_pid" 2>/dev/null || true
    wait "$service_pid" 2>/dev/null || true
  fi
}
trap cleanup_service EXIT

ready=false
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == "true" ]]

EXPECTED_CODE="$expected_code" node --input-type=module -e '
  const expectedCode = process.env.EXPECTED_CODE;
  const submitted = await fetch("http://127.0.0.1:3000/api/scan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ repositoryUrl: "https://github.com/OWASP/NodeGoat" }),
  });
  const submission = await submitted.json();
  if (submitted.status !== 202 || submission.status !== "Queued") throw new Error("failure scan was not queued");
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const response = await fetch(`http://127.0.0.1:3000/api/scan/${submission.scanId}`);
    const result = await response.json();
    if (result.status === "Failed") {
      if (result.errorCode !== expectedCode) throw new Error(`unexpected failure: ${JSON.stringify(result)}`);
      console.log(JSON.stringify({ workload: "failure", expectedCode, result }));
      process.exit(0);
    }
    if (result.status !== "Queued" && result.status !== "Scanning") throw new Error(`unexpected status: ${result.status}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("failure scan did not reach Failed");
'
cleanup_service
trap - EXIT

FAILURE_LOG="$log" EXPECTED_CODE="$expected_code" node -e '
  const fs = require("node:fs");
  const entries = fs.readFileSync(process.env.FAILURE_LOG, "utf8").trim().split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const failure = entries.find((entry) => entry.msg === "scan failed");
  if (failure?.errorCode !== process.env.EXPECTED_CODE) throw new Error("expected failure was not logged");
  if (process.env.EXPECTED_CODE !== "WORKSPACE_PREPARATION_FAILED" && !entries.some((entry) => entry.msg === "workspace cleanup completed")) {
    throw new Error("failure workspace was not cleaned");
  }
  const workspace = "/workspace/code-guardian";
  if (fs.existsSync(workspace) && fs.readdirSync(workspace).length !== 0) throw new Error("failure workspace remains");
'
rm -rf "$work" /workspace/code-guardian
