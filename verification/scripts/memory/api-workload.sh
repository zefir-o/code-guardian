#!/usr/bin/env bash
set -euo pipefail

mode="${1:?local or server mode is required}"
[[ "$mode" == "local" || "$mode" == "server" ]]
expected_scan_count="${EXPECTED_SCAN_COUNT:-2}"
log=/tmp/code-guardian-api.log
client_evidence=/tmp/code-guardian-api-evidence.json
monitor_result=/tmp/code-guardian-process-evidence.json
large_repository_facts=/tmp/large-repository-facts.jsonl
rm -f "$log" "$client_evidence" "$monitor_result" "$large_repository_facts"
if [[ "${LARGE_REPOSITORY_DIAGNOSTICS:-false}" == "true" ]]; then
  export PATH="/verification/scripts/memory/instrumented-bin:$PATH"
  export LARGE_REPOSITORY_FACTS_PATH="$large_repository_facts"
fi
rm -rf /workspace/code-guardian

peak_path=/sys/fs/cgroup/memory.peak
[[ -r "$peak_path" ]] || peak_path=/sys/fs/cgroup/memory.max_usage_in_bytes
NODE_OPTIONS="--max-old-space-size=48 --max-semi-space-size=1" node /app/node_modules/prisma/build/index.js migrate deploy
printf '{"stage":"migrations","peakBytes":%s}\n' "$(<"$peak_path")"
node /app/dist/index.js >"$log" 2>&1 &
service_pid=$!
monitor_pid=
evictor_pid=
cleanup_service() {
  if kill -0 "$service_pid" 2>/dev/null; then
    kill -TERM "$service_pid" 2>/dev/null || true
    wait "$service_pid" 2>/dev/null || true
  fi
}
cleanup_monitor() {
  if [[ -n "$monitor_pid" ]] && kill -0 "$monitor_pid" 2>/dev/null; then
    kill -TERM "$monitor_pid" 2>/dev/null || true
    wait "$monitor_pid" 2>/dev/null || true
  fi
}
cleanup_evictor() {
  if [[ -n "$evictor_pid" ]] && kill -0 "$evictor_pid" 2>/dev/null; then
    kill -TERM "$evictor_pid" 2>/dev/null || true
    wait "$evictor_pid" 2>/dev/null || true
  fi
}
cleanup_workload() {
  cleanup_service
  cleanup_monitor
  cleanup_evictor
}
trap cleanup_workload EXIT

ready=false
for _ in $(seq 1 120); do
  if curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == "true" ]]
printf '{"stage":"ready","peakBytes":%s}\n' "$(<"$peak_path")"

if [[ "${EVICT_PAGE_CACHE:-false}" == "true" ]]; then
  while true; do
    vmtouch -e -q /workspace/code-guardian >/dev/null 2>&1 || true
    sleep 0.5
  done &
  evictor_pid=$!
fi

samples_path=
if [[ "${PROCESS_SAMPLES:-false}" == "true" ]]; then
  samples_path=/tmp/code-guardian-process-samples.jsonl
  rm -f "$samples_path"
fi
bash /verification/scripts/memory/process-monitor.sh "$monitor_result" "$service_pid" "$samples_path" &
monitor_pid=$!
git --version
trivy --version
API_RESULT_PATH="$client_evidence" SCAN_COUNT="$expected_scan_count" node /verification/scripts/memory/api-client.mjs
printf '{"stage":"scans-complete","peakBytes":%s}\n' "$(<"$peak_path")"
if [[ "${LARGE_REPOSITORY_DIAGNOSTICS:-false}" == "true" ]]; then
  MIN_CLONE_BYTES="${MIN_CLONE_BYTES:-0}" node /verification/scripts/memory/large-repository-summary.mjs "$log" "$large_repository_facts"
fi
cleanup_workload
trap - EXIT

API_LOG="$log" API_RESULT_PATH="$client_evidence" MONITOR_RESULT="$monitor_result" API_MODE="$mode" EXPECTED_SCAN_COUNT="$expected_scan_count" node -e '
  const fs = require("node:fs");
  const entries = fs.readFileSync(process.env.API_LOG, "utf8").trim().split("\n").flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
  const claims = entries.filter((entry) => entry.msg === "job claimed");
  const trivyStarts = entries.filter((entry) => entry.msg === "external command started" && entry.command === "trivy");
  const cloneStarts = entries.filter((entry) => entry.msg === "external command started" && entry.command === "git");
  const cleanup = entries.filter((entry) => entry.msg === "workspace cleanup completed");
  const maxActiveScans = Math.max(0, ...claims.map((entry) => entry.activeScans));
  const expected = Number(process.env.EXPECTED_SCAN_COUNT);
  if (claims.length !== expected || maxActiveScans !== 1) throw new Error(`${expected} scans did not execute serially with one active pipeline`);
  if (trivyStarts.length !== expected || cloneStarts.length !== expected || cleanup.length !== expected) {
    throw new Error(`expected ${expected} clone, scanner, and cleanup executions`);
  }
  const monitor = JSON.parse(fs.readFileSync(process.env.MONITOR_RESULT, "utf8"));
  if (monitor.maxObservedManagedGitProcesses > 1 || monitor.maxObservedManagedTrivyProcesses > 1 || monitor.maxObservedTrivyProcesses > 1) {
    throw new Error(`managed subprocess bound exceeded: ${JSON.stringify(monitor)}`);
  }
  const workspace = "/workspace/code-guardian";
  if (fs.existsSync(workspace) && fs.readdirSync(workspace).length !== 0) throw new Error("scan workspaces remain");
  const client = JSON.parse(fs.readFileSync(process.env.API_RESULT_PATH, "utf8"));
  console.log(JSON.stringify({
    workload: "api",
    mode: process.env.API_MODE,
    scanCount: claims.length,
    maxActiveScans,
    ...monitor,
    cleanup: true,
    ...client,
  }));
'
# Keep log/client/monitor artifacts until verify-wsl.sh copies them from the stopped container.
rm -rf /workspace/code-guardian
