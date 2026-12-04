#!/usr/bin/env bash
set -uo pipefail

mode="${MEMORY_MODE:-unknown}"
expected_limit="${EXPECTED_MEMORY_BYTES:-200000000}"
result_path="${MEMORY_RESULT_PATH:-/tmp/code-guardian-memory-evidence.json}"
root="${CGROUP_ROOT:-/sys/fs/cgroup}"

emit_inconclusive() {
  local reason="$1"
  MEMORY_MODE="$mode" MEMORY_REASON="$reason" MEMORY_RESULT_PATH="$result_path" node -e '
    const evidence = {
      schemaVersion: 1,
      mode: process.env.MEMORY_MODE,
      outcome: "inconclusive",
      correctness: false,
      error: process.env.MEMORY_REASON,
    };
    const output = JSON.stringify(evidence);
    require("node:fs").writeFileSync(process.env.MEMORY_RESULT_PATH, output + "\n");
    console.log(output);
  '
  exit 2
}

[[ "$expected_limit" =~ ^[0-9]+$ ]] || emit_inconclusive "EXPECTED_MEMORY_BYTES must be an integer"
page_size="$(getconf PAGE_SIZE)"
[[ "$page_size" =~ ^[0-9]+$ ]] || emit_inconclusive "system page size is unavailable"
expected_effective_limit=$((expected_limit / page_size * page_size))

if [[ -r "$root/memory.max" ]]; then
  cgroup_version=2
  limit_path="$root/memory.max"
  peak_path="$root/memory.peak"
  swap_path="$root/memory.swap.max"
  [[ -r "$peak_path" ]] || emit_inconclusive "cgroup v2 memory.peak is unavailable"
  [[ -r "$swap_path" ]] || emit_inconclusive "cgroup v2 memory.swap.max is unavailable"
  limit_bytes="$(<"$limit_path")"
  swap_limit="$(<"$swap_path")"
  [[ "$limit_bytes" == "$expected_effective_limit" ]] || emit_inconclusive "unexpected page-aligned cgroup v2 memory limit: $limit_bytes (expected $expected_effective_limit)"
  [[ "$swap_limit" == "0" ]] || emit_inconclusive "swap is not disabled by the cgroup v2 limit: $swap_limit"
  swap_limit_bytes=0
elif [[ -r "$root/memory.limit_in_bytes" ]]; then
  cgroup_version=1
  limit_path="$root/memory.limit_in_bytes"
  peak_path="$root/memory.max_usage_in_bytes"
  swap_path="$root/memory.memsw.limit_in_bytes"
  [[ -r "$peak_path" ]] || emit_inconclusive "cgroup v1 memory.max_usage_in_bytes is unavailable"
  [[ -r "$swap_path" ]] || emit_inconclusive "cgroup v1 memory.memsw.limit_in_bytes is unavailable"
  limit_bytes="$(<"$limit_path")"
  swap_limit_bytes="$(<"$swap_path")"
  [[ "$limit_bytes" == "$expected_effective_limit" ]] || emit_inconclusive "unexpected page-aligned cgroup v1 memory limit: $limit_bytes (expected $expected_effective_limit)"
  [[ "$swap_limit_bytes" == "$expected_effective_limit" ]] || emit_inconclusive "unexpected page-aligned cgroup v1 memory+swap limit: $swap_limit_bytes (expected $expected_effective_limit)"
else
  emit_inconclusive "no supported cgroup memory limit is readable at $root"
fi

if [[ $# -eq 0 ]]; then
  emit_inconclusive "no workload command was supplied"
fi

set +e
"$@"
workload_exit=$?
set -e

set +e
trivy_provenance="$(node /verification/scripts/memory/trivy-provenance.ts)"
provenance_exit=$?
set -e
if [[ $provenance_exit -ne 0 || -z "$trivy_provenance" ]]; then
  trivy_provenance="{\"status\":\"unavailable\",\"error\":\"Trivy provenance collector exited ${provenance_exit}\"}"
fi
export TRIVY_PROVENANCE="$trivy_provenance"

[[ -r "$peak_path" ]] || emit_inconclusive "peak accounting disappeared after the workload"
peak_bytes="$(<"$peak_path")"
[[ "$peak_bytes" =~ ^[0-9]+$ ]] || emit_inconclusive "peak accounting is not numeric: $peak_bytes"
(( peak_bytes <= limit_bytes )) || {
  MEMORY_MODE="$mode" MEMORY_RESULT_PATH="$result_path" PEAK_BYTES="$peak_bytes" EXPECTED_MEMORY_BYTES="$expected_limit" EFFECTIVE_MEMORY_BYTES="$limit_bytes" node -e '
    const limitBytes = Number(process.env.EFFECTIVE_MEMORY_BYTES);
    const peakBytes = Number(process.env.PEAK_BYTES);
    const evidence = {
      schemaVersion: 1,
      mode: process.env.MEMORY_MODE,
      outcome: "limit_exceeded",
      correctness: false,
      configuredLimitBytes: Number(process.env.EXPECTED_MEMORY_BYTES),
      limitBytes,
      peakBytes,
      headroomBytes: limitBytes - peakBytes,
      trivyProvenance: JSON.parse(process.env.TRIVY_PROVENANCE),
    };
    const output = JSON.stringify(evidence);
    require("node:fs").writeFileSync(process.env.MEMORY_RESULT_PATH, output + "\n");
    console.log(output);
  '
  exit 1
}

MEMORY_MODE="$mode" MEMORY_RESULT_PATH="$result_path" CGROUP_VERSION="$cgroup_version" \
  EXPECTED_MEMORY_BYTES="$expected_limit" EFFECTIVE_MEMORY_BYTES="$limit_bytes" PEAK_BYTES="$peak_bytes" SWAP_LIMIT_BYTES="$swap_limit_bytes" \
  WORKLOAD_EXIT="$workload_exit" node -e '
    const { execFileSync } = require("node:child_process");
    const exitCode = Number(process.env.WORKLOAD_EXIT);
    const limitBytes = Number(process.env.EFFECTIVE_MEMORY_BYTES);
    const peakBytes = Number(process.env.PEAK_BYTES);
    const trivyProvenance = JSON.parse(process.env.TRIVY_PROVENANCE);
    const evidence = {
      schemaVersion: 1,
      mode: process.env.MEMORY_MODE,
      outcome: exitCode === 0 ? "passed" : "workload_failed",
      correctness: exitCode === 0,
      workloadExitCode: exitCode,
      cgroupVersion: Number(process.env.CGROUP_VERSION),
      limitEnforced: true,
      configuredLimitBytes: Number(process.env.EXPECTED_MEMORY_BYTES),
      limitBytes,
      swapLimitBytes: Number(process.env.SWAP_LIMIT_BYTES),
      peakBytes,
      headroomBytes: limitBytes - peakBytes,
      image: process.env.IMAGE_REF || "code-guardian:node24.14.1-trivy0.77.0",
      nodeVersion: process.version,
      gitVersion: execFileSync("git", ["--version"], { encoding: "utf8" }).trim(),
      trivyVersion: trivyProvenance.client?.version ? `Version: ${trivyProvenance.client.version}` : "unknown",
      trivyProvenance,
    };
    const output = JSON.stringify(evidence);
    require("node:fs").writeFileSync(process.env.MEMORY_RESULT_PATH, output + "\n");
    console.log(output);
  '
exit "$workload_exit"
