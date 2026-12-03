#!/usr/bin/env bash
set -uo pipefail

mode="${1:?use smoke, run, attached, missing-accounting, target-failure, or cleanup}"
shift || true
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
run_name="benchmark-$(date +%Y%m%d%H%M%S)-$$"
evidence_dir="$repo_root/tmp/benchmark-evidence/$run_name"
project="code-guardian-${run_name}"
attached=false
if [[ "$mode" == "attached" ]]; then
  attached=true
  project="${BENCHMARK_COMPOSE_PROJECT:-code-guardian}"
fi
if [[ "$mode" == "cleanup" ]]; then
  project="${BENCHMARK_COMPOSE_PROJECT:?set BENCHMARK_COMPOSE_PROJECT to the benchmark-owned project}"
  docker compose -f "$repo_root/docker-compose.yml" -p "$project" --profile benchmark down --volumes --remove-orphans
  exit $?
fi
minimum_free="${BENCHMARK_MINIMUM_FREE_BYTES:-1073741824}"
available_free="$(df -PB1 "$repo_root" 2>/dev/null | awk 'NR == 2 {print $4}')"
if [[ ! "$available_free" =~ ^[0-9]+$ ]]; then
  echo 'Benchmark preflight failed: free disk space is unavailable' >&2
  exit 2
fi
if (( available_free < minimum_free )); then
  echo "Benchmark preflight failed: $available_free bytes available, $minimum_free bytes required; no containers or evidence files were created" >&2
  exit 2
fi
mkdir -p "$evidence_dir"
compose=(docker compose -f "$repo_root/docker-compose.yml" -p "$project")
generator_name="${project}-generator"
sample_name="$run_name.jsonl"
sample_path="/app/data/benchmark-samples/$sample_name"
sampler_host_pid=
sampler_container_pid=
app_container_id=
started_fresh=false
generator_host_pid=

inspect_target() {
  if [[ -n "$app_container_id" ]]; then
    docker inspect "$app_container_id" --format '{{json .State}}' >"$evidence_dir/docker-state.json" 2>"$evidence_dir/docker-state-error.log" || true
  fi
}

stop_sampler() {
  if [[ -n "$sampler_container_pid" ]]; then
    "${compose[@]}" exec -T app sh -c "kill -TERM '$sampler_container_pid' 2>/dev/null || true" >/dev/null 2>&1 || true
  fi
  if [[ -n "$sampler_host_pid" ]]; then
    kill -TERM "$sampler_host_pid" 2>/dev/null || true
    wait "$sampler_host_pid" 2>/dev/null || true
  fi
}

preserve_evidence() {
  inspect_target
  stop_sampler
  if [[ -f "$evidence_dir/output.json" ]]; then
    run_id="$(sed -n 's/.*"runId": "\([^"]*\)".*/\1/p' "$evidence_dir/output.json" | tail -n 1)"
    if [[ -n "$run_id" ]]; then
      "${compose[@]}" --profile benchmark run --rm --no-deps --entrypoint node benchmark \
        /app/node_modules/tsx/dist/cli.mjs /app/scripts/benchmark.ts report --run "$run_id" --json \
        >"$evidence_dir/report.json" 2>"$evidence_dir/report-error.log" || true
    fi
  fi
  "${compose[@]}" cp "app:/app/data/code-guardian-benchmark.db" "$evidence_dir/benchmark.db" \
    >"$evidence_dir/copy.log" 2>&1 || true
  cp "$repo_root/docker-compose.yml" "$evidence_dir/compose.yml"
  printf '%s\n' "$project" >"$evidence_dir/project.txt"
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [[ -n "$generator_host_pid" ]]; then
    wait "$generator_host_pid" 2>/dev/null || true
  fi
  preserve_evidence
  if [[ "$attached" == "false" && "$started_fresh" == "true" && "${BENCHMARK_KEEP_CONTAINERS:-false}" != "true" ]]; then
    "${compose[@]}" --profile benchmark down --volumes --remove-orphans >"$evidence_dir/cleanup.log" 2>&1 || true
  elif [[ -n "$generator_name" ]]; then
    docker rm -f "$generator_name" >/dev/null 2>&1 || true
  fi
  echo "Benchmark evidence: $evidence_dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$attached" == "false" ]]; then
  "${compose[@]}" --profile benchmark up -d app || exit 1
  started_fresh=true
fi
app_container_id="$("${compose[@]}" ps -q app)"
[[ -n "$app_container_id" ]] || { echo 'application container is unavailable' >&2; exit 1; }
ready=false
for _ in $(seq 1 120); do
  if "${compose[@]}" exec -T app curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == "true" ]] || { echo 'application did not become ready' >&2; exit 1; }

if [[ "$mode" != "missing-accounting" ]]; then
  "${compose[@]}" exec -T app mkdir -p /app/data/benchmark-samples
  "${compose[@]}" exec -T -e BENCHMARK_CONTAINER_ID="$app_container_id" -e BENCHMARK_CONFIGURED_MEMORY_BYTES=200000000 app \
    bash -c "echo \$\$ >'/app/data/benchmark-samples/$run_name.sampler.pid'; exec bash /app/scripts/benchmark-resource-sampler.sh --output '$sample_path' --service-pid 1 --interval 1s" \
    >"$evidence_dir/sampler.log" 2>&1 &
  sampler_host_pid=$!
  for _ in $(seq 1 20); do
    sampler_container_pid="$("${compose[@]}" exec -T app sh -c "cat '/app/data/benchmark-samples/$run_name.sampler.pid' 2>/dev/null || true")"
    [[ -n "$sampler_container_pid" ]] && break
    sleep 0.1
  done
fi

if [[ "$mode" == "smoke" ]]; then
  set -- --profile validation --cases 10 --concurrency 2 --max-duration 2m --max-db-size 16MiB
elif [[ "$mode" == "missing-accounting" ]]; then
  set -- --profile validation --cases 10 --concurrency 2 --max-duration 2m --max-db-size 16MiB
elif [[ "$mode" == "target-failure" ]]; then
  set -- --profile validation --cases 1000 --concurrency 2 --max-duration 5m --max-db-size 32MiB
fi
set -- "$@" --sample-file "$sample_path"

if [[ "$mode" == "target-failure" ]]; then
  BENCHMARK_ATTACHED="$attached" "${compose[@]}" --profile benchmark run --rm --name "$generator_name" \
    -e BENCHMARK_ATTACHED="$attached" benchmark "$@" >"$evidence_dir/output.json" 2>"$evidence_dir/run-error.log" &
  generator_host_pid=$!
  sleep 3
  "${compose[@]}" kill app >/dev/null 2>&1 || true
  wait "$generator_host_pid"
  run_status=$?
  generator_host_pid=
  if [[ $run_status -eq 0 ]]; then
    echo 'deliberate target failure unexpectedly passed' >&2
    exit 1
  fi
  exit "$run_status"
fi

BENCHMARK_ATTACHED="$attached" "${compose[@]}" --profile benchmark run --rm --name "$generator_name" \
  -e BENCHMARK_ATTACHED="$attached" benchmark "$@" >"$evidence_dir/output.json" 2>"$evidence_dir/run-error.log"
run_status=$?
cat "$evidence_dir/output.json"
cat "$evidence_dir/run-error.log" >&2
inspect_target
"${compose[@]}" exec -T app node -e '
  const fs = require("node:fs");
  const root = "/tmp/code-guardian";
  const remainingEntries = fs.existsSync(root) ? fs.readdirSync(root) : [];
  console.log(JSON.stringify({ root, remainingEntries, cleaned: remainingEntries.length === 0 }));
' >"$evidence_dir/cleanup.json" 2>"$evidence_dir/cleanup-error.log" || true
if ! grep -q '"cleaned":true' "$evidence_dir/cleanup.json"; then
  echo 'application workspace cleanup could not be verified' >&2
  exit 1
fi
if [[ -s "$evidence_dir/docker-state.json" ]]; then
  oom="$(sed -n 's/.*"OOMKilled":\([^,]*\).*/\1/p' "$evidence_dir/docker-state.json")"
  exit_code="$(sed -n 's/.*"ExitCode":\([^,]*\).*/\1/p' "$evidence_dir/docker-state.json")"
  if [[ "$oom" == "true" || "$exit_code" != "0" ]]; then
    echo "application terminal state requires investigation: OOMKilled=$oom ExitCode=$exit_code" >&2
    exit 1
  fi
fi
if grep -q '"verdict": "limit-exceeded"' "$evidence_dir/output.json"; then
  echo 'application kernel peak exceeds the effective cgroup memory limit' >&2
  exit 1
fi
if [[ "$mode" == "missing-accounting" ]] && ! grep -q '"verdict": "inconclusive"' "$evidence_dir/output.json"; then
  echo 'missing accounting was not marked inconclusive' >&2
  exit 1
fi
exit "$run_status"
