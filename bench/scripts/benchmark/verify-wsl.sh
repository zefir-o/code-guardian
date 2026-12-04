#!/usr/bin/env bash
set -uo pipefail

mode="${1:?use smoke, run, attached, missing-accounting, target-failure, or cleanup}"
shift || true
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
run_name="benchmark-$(date +%Y%m%d%H%M%S)-$$"
evidence_dir="$repo_root/tmp/benchmark-evidence/$run_name"
app_project="${APP_COMPOSE_PROJECT:-code-guardian}"
project="${BENCHMARK_COMPOSE_PROJECT:-code-guardian-benchmark-${run_name}}"
attached=false
if [[ "$mode" == "attached" ]]; then
  attached=true
  project="${BENCHMARK_COMPOSE_PROJECT:-code-guardian-benchmark}"
elif [[ "$mode" == "cleanup" ]]; then
  project="${BENCHMARK_COMPOSE_PROJECT:?set BENCHMARK_COMPOSE_PROJECT to the benchmark-owned project}"
fi

require_distinct_projects() {
  if [[ "$project" == "$app_project" ]]; then
    echo 'benchmark and application Compose project names must differ; refusing benchmark cleanup' >&2
    return 1
  fi
}

require_distinct_projects || exit 2
app_compose=(docker compose -f "$repo_root/docker-compose.yml" -p "$app_project")
benchmark_compose=(docker compose -f "$repo_root/docker-compose.benchmark.yml" -p "$project")

app_container_id() {
  "${app_compose[@]}" ps -q app 2>/dev/null
}

app_database_fingerprint() {
  "${app_compose[@]}" exec -T app sh -c '
    sha256sum /app/data/code-guardian.db
    for suffix in -wal -shm; do
      if [ -f "/app/data/code-guardian.db${suffix}" ]; then
        sha256sum "/app/data/code-guardian.db${suffix}"
      fi
    done
  ' 2>/dev/null
}

verify_app_identity() {
  local expected="$1"
  local current
  current="$(app_container_id)"
  [[ -n "$expected" && "$current" == "$expected" ]]
}

verify_benchmark_ownership() {
  local containers
  local volumes
  local resource
  local config_files
  local service
  local volume_name
  if ! containers="$(docker ps -aq --filter "label=com.docker.compose.project=$project")"; then
    echo 'benchmark container ownership could not be queried; refusing cleanup' >&2
    return 1
  fi
  if ! volumes="$(docker volume ls -q --filter "label=com.docker.compose.project=$project")"; then
    echo 'benchmark volume ownership could not be queried; refusing cleanup' >&2
    return 1
  fi
  if [[ -z "${containers//[[:space:]]/}" && -z "${volumes//[[:space:]]/}" ]]; then
    echo 'no benchmark-owned Compose resources were found; refusing cleanup' >&2
    return 1
  fi
  while IFS= read -r resource; do
    [[ -n "$resource" ]] || continue
    if ! config_files="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.config_files" }}' "$resource")"; then
      echo 'benchmark container labels could not be inspected; refusing cleanup' >&2
      return 1
    fi
    if ! service="$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.service" }}' "$resource")"; then
      echo 'benchmark service labels could not be inspected; refusing cleanup' >&2
      return 1
    fi
    if [[ "$config_files" != "docker-compose.benchmark.yml" && "$config_files" != */docker-compose.benchmark.yml ]]; then
      echo 'the selected project contains containers not owned by the benchmark Compose file; refusing cleanup' >&2
      return 1
    fi
    if [[ "$service" != "benchmark" ]]; then
      echo 'the selected project contains a non-benchmark service; refusing cleanup' >&2
      return 1
    fi
  done <<< "$containers"
  while IFS= read -r resource; do
    [[ -n "$resource" ]] || continue
    if ! volume_name="$(docker volume inspect --format '{{ index .Labels "com.docker.compose.volume" }}' "$resource")"; then
      echo 'benchmark volume labels could not be inspected; refusing cleanup' >&2
      return 1
    fi
    if [[ "$volume_name" != "benchmark-data" ]]; then
      echo 'the selected project contains a non-benchmark volume; refusing cleanup' >&2
      return 1
    fi
  done <<< "$volumes"
}

cleanup_project() {
  local expected_id="$1"
  local before="$2"
  local -a volume_args=()
  require_distinct_projects || return 1
  verify_benchmark_ownership || return 1
  if [[ "${BENCHMARK_DELETE_VOLUMES:-false}" == "true" ]]; then
    volume_args=(--volumes)
  fi
  "${benchmark_compose[@]}" down --remove-orphans "${volume_args[@]}"
  local status=$?
  local after
  after="$(app_database_fingerprint)"
  if ! verify_app_identity "$expected_id" || [[ -z "$before" || "$after" != "$before" ]]; then
    echo 'benchmark cleanup changed the application container identity or database state' >&2
    return 1
  fi
  return "$status"
}

if [[ "$mode" == "cleanup" ]]; then
  initial_id="$(app_container_id)"
  before_cleanup="$(app_database_fingerprint)"
  cleanup_project "$initial_id" "$before_cleanup"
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
export BENCHMARK_EVIDENCE_SOURCE="$evidence_dir"
generator_name="${project}-generator"
sampler_host_pid=
sampler_container_pid=
initial_app_id=
generator_host_pid=
evidence_preserved=false
expect_run_report=true

inspect_target() {
  if [[ -n "$initial_app_id" ]]; then
    docker inspect "$initial_app_id" --format '{{json .State}}' >"$evidence_dir/docker-state.json" 2>"$evidence_dir/docker-state-error.log" || true
  fi
}

stop_sampler() {
  if [[ -n "$sampler_container_pid" ]]; then
    "${app_compose[@]}" exec -T app sh -c "kill -TERM '$sampler_container_pid' 2>/dev/null || true" >/dev/null 2>&1 || true
    sampler_container_pid=
  fi
  if [[ -n "$sampler_host_pid" ]]; then
    kill -TERM "$sampler_host_pid" 2>/dev/null || true
    wait "$sampler_host_pid" 2>/dev/null || true
    sampler_host_pid=
  fi
}

preserve_evidence() {
  if [[ "$evidence_preserved" == "true" ]]; then
    return 0
  fi
  evidence_preserved=true
  stop_sampler
  inspect_target
  local evidence_status=0
  local run_id=""
  if [[ -f "$evidence_dir/output.json" ]]; then
    run_id="$(sed -n 's/.*"runId": "\([^"]*\)".*/\1/p' "$evidence_dir/output.json" | tail -n 1)"
  fi
  if [[ -n "$run_id" ]]; then
    if ! "${benchmark_compose[@]}" run --rm --no-deps --entrypoint node benchmark \
      /bench/node_modules/tsx/dist/cli.mjs /bench/scripts/benchmark-drain-samples.ts \
      --run "$run_id" --sample-file /evidence/samples.jsonl \
      >"$evidence_dir/drain.json" 2>"$evidence_dir/drain-error.log"; then
      echo 'benchmark sample drain/import failed' >&2
      evidence_status=1
    elif ! "${benchmark_compose[@]}" run --rm --no-deps --entrypoint node benchmark \
      /bench/node_modules/tsx/dist/cli.mjs /bench/scripts/benchmark.ts report --run "$run_id" --json \
      >"$evidence_dir/report.json" 2>"$evidence_dir/report-error.log"; then
      echo 'final benchmark report generation failed' >&2
      evidence_status=1
    fi
  fi
  docker cp "$generator_name:/bench/data/code-guardian-benchmark.db" "$evidence_dir/benchmark.db" \
    >"$evidence_dir/copy.log" 2>&1 || true
  for suffix in -wal -shm; do
    docker cp "$generator_name:/bench/data/code-guardian-benchmark.db${suffix}" "$evidence_dir/benchmark.db${suffix}" \
      >>"$evidence_dir/copy.log" 2>&1 || true
  done
  cp "$repo_root/docker-compose.yml" "$evidence_dir/compose-application.yml" || evidence_status=1
  cp "$repo_root/docker-compose.benchmark.yml" "$evidence_dir/compose-benchmark.yml" || evidence_status=1
  printf '%s\n' "$project" >"$evidence_dir/project.txt" || evidence_status=1
  printf '%s\n' "$initial_app_id" >"$evidence_dir/application-container-id.txt" || evidence_status=1
  return "$evidence_status"
}

cleanup() {
  status=$?
  trap - EXIT INT TERM
  if [[ -n "$generator_host_pid" ]]; then
    wait "$generator_host_pid" 2>/dev/null || true
  fi
  if ! preserve_evidence; then
    echo 'benchmark evidence finalization failed' >&2
    status=1
  fi
  before_cleanup="$(app_database_fingerprint)"
  if [[ "${BENCHMARK_KEEP_CONTAINERS:-false}" != "true" ]]; then
    if [[ "$attached" == "false" ]]; then
      cleanup_project "$initial_app_id" "$before_cleanup" >"$evidence_dir/cleanup.log" 2>&1 || status=1
    else
      docker rm -f "$generator_name" >/dev/null 2>&1 || true
      after_cleanup="$(app_database_fingerprint)"
      if ! verify_app_identity "$initial_app_id" || [[ -z "$before_cleanup" || "$after_cleanup" != "$before_cleanup" ]]; then
        echo 'benchmark cleanup changed the application container identity or database state' >&2
        status=1
      fi
    fi
  else
    docker rm -f "$generator_name" >/dev/null 2>&1 || true
    after_cleanup="$(app_database_fingerprint)"
    if ! verify_app_identity "$initial_app_id" || [[ -z "$before_cleanup" || "$after_cleanup" != "$before_cleanup" ]]; then
      echo 'benchmark cleanup changed the application container identity or database state' >&2
      status=1
    fi
  fi
  echo "Benchmark evidence: $evidence_dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

initial_app_id="$(app_container_id)"
[[ -n "$initial_app_id" ]] || { echo 'an existing application container is required' >&2; exit 1; }
ready=false
for _ in $(seq 1 120); do
  if "${app_compose[@]}" exec -T app curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == "true" ]] || { echo 'the existing application is not ready' >&2; exit 1; }

"${benchmark_compose[@]}" build || exit 1
"${benchmark_compose[@]}" run --rm --no-deps --entrypoint cat benchmark /bench/dist/src/resource-sampler.js \
  >"$evidence_dir/sampler.mjs" 2>"$evidence_dir/sampler-extract.log" || exit 1

if [[ "$mode" != "missing-accounting" ]]; then
  "${app_compose[@]}" exec -T \
    -e BENCHMARK_CONTAINER_ID="$initial_app_id" \
    -e BENCHMARK_CONFIGURED_MEMORY_BYTES=200000000 \
    -e BENCHMARK_RESOURCE_SAMPLER_STDIN=1 \
    app sh -c 'printf "sampler-pid=%s\n" "$$" >&2; exec node --input-type=module' \
    <"$evidence_dir/sampler.mjs" >"$evidence_dir/samples.jsonl" 2>"$evidence_dir/sampler.log" &
  sampler_host_pid=$!
  for _ in $(seq 1 50); do
    sampler_container_pid="$(sed -n 's/^sampler-pid=\([0-9][0-9]*\)$/\1/p' "$evidence_dir/sampler.log" | tail -n 1)"
    [[ -n "$sampler_container_pid" ]] && break
    sleep 0.1
  done
  [[ -n "$sampler_container_pid" ]] || { echo 'application sampler PID could not be determined' >&2; exit 1; }
fi

if [[ "$mode" == "smoke" ]]; then
  set -- --profile validation --cases 10 --concurrency 2 --max-duration 2m --max-db-size 16MiB
elif [[ "$mode" == "missing-accounting" ]]; then
  set -- --profile validation --cases 10 --concurrency 2 --max-duration 2m --max-db-size 16MiB
elif [[ "$mode" == "target-failure" ]]; then
  set -- --profile validation --cases 10 --concurrency 2 --max-duration 2m --max-db-size 16MiB
fi
case "${1:-}" in
  resume|report|compare|corpus|help)
    if [[ "${1:-}" != "resume" ]]; then
      expect_run_report=false
    fi
    ;;
  *) set -- "$@" --sample-file /evidence/samples.jsonl ;;
esac
target_environment=()
if [[ "$mode" == "target-failure" ]]; then
  target_environment=(-e BENCHMARK_TARGET=http://127.0.0.1:1)
fi

"${benchmark_compose[@]}" run --no-deps --name "$generator_name" \
  -e BENCHMARK_ATTACHED=true "${target_environment[@]}" benchmark "$@" \
  >"$evidence_dir/output.json" 2>"$evidence_dir/run-error.log"
run_status=$?
cat "$evidence_dir/output.json"
cat "$evidence_dir/run-error.log" >&2
if ! preserve_evidence; then
  echo 'final benchmark resource evidence could not be preserved' >&2
  exit 1
fi
if [[ "$expect_run_report" == "true" && ! -s "$evidence_dir/report.json" ]]; then
  echo 'final benchmark resource evidence has no run report' >&2
  exit 1
fi
"${app_compose[@]}" exec -T app node -e '
  const fs = require("node:fs");
  const root = "/workspace/code-guardian";
  const remainingEntries = fs.existsSync(root) ? fs.readdirSync(root) : [];
  console.log(JSON.stringify({ root, remainingEntries, cleaned: remainingEntries.length === 0 }));
' >"$evidence_dir/cleanup.json" 2>"$evidence_dir/cleanup-error.log" || true
if ! grep -q '"cleaned":true' "$evidence_dir/cleanup.json"; then
  echo 'application workspace cleanup could not be verified' >&2
  exit 1
fi
if ! verify_app_identity "$initial_app_id"; then
  echo 'benchmark execution replaced the application container' >&2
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
if grep -q '"verdict": "limit-exceeded"' "$evidence_dir/report.json"; then
  echo 'application kernel peak exceeds the effective cgroup memory limit' >&2
  exit 1
fi
if [[ "$mode" == "missing-accounting" ]] && ! grep -q '"verdict": "inconclusive"' "$evidence_dir/report.json"; then
  echo 'missing accounting was not marked inconclusive' >&2
  exit 1
fi
if [[ "$mode" == "target-failure" && $run_status -eq 0 ]]; then
  echo 'unreachable target unexpectedly passed' >&2
  exit 1
fi
exit "$run_status"
