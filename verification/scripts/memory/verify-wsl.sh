#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$root"
evidence_dir="${EVIDENCE_DIR:-$root/tmp/memory-evidence}"
image="${IMAGE_REF:-code-guardian:node24.14.1-trivy0.77.0}"
mkdir -p "$evidence_dir"

remove_container() {
  docker rm -f -v "$1" >/dev/null 2>&1 || true
}

remove_local_verification_volumes() {
  docker volume rm \
    code-guardian_verification-local-data \
    code-guardian_verification-local-workspace \
    code-guardian_verification-local-256-data \
    code-guardian_verification-local-256-workspace >/dev/null 2>&1 || true
}

run_workload() {
  local mode="$1"
  shift
  local name="code-guardian-memory-${mode}"
  local service="${COMPOSE_SERVICE:-app}"
  local result_container_path="${RESULT_CONTAINER_PATH:-/tmp/code-guardian-memory-evidence.json}"
  local expected_memory="${EXPECTED_MEMORY_BYTES:-200000000}"
  local workspace_mount=(--volume /workspace)
  local prepared_fixture_mount=()
  if [[ "$mode" == "fixture-200m" || "$mode" == "fixture-256m" ]]; then
    prepared_fixture_mount=(--volume "$evidence_dir/code-guardian-525m-fixture.json:/fixture/trivy-fixture.json:ro")
  fi
  local compose=(docker compose -f docker-compose.yml)
  if [[ -n "${CGROUP_PARENT:-}" ]]; then
    compose+=(-f verification/scripts/memory/cgroup-parent.yml)
  fi
  if [[ "$service" == "disk-full" ]]; then
    workspace_mount=()
  fi
  if [[ "$service" != "app" ]]; then
    compose+=(-f docker-compose.verification.yml)
  fi
  remove_container "$name"
  rm -f "$evidence_dir/$mode.json" "$evidence_dir/$mode.container.json" \
    "$evidence_dir/$mode.api.log" "$evidence_dir/$mode.api-client.json" \
    "$evidence_dir/$mode.process-monitor.json" "$evidence_dir/$mode.repository-facts.jsonl" \
    "$evidence_dir/$mode.workspace-residue.json"
  set +e
  COMPOSE_PROFILES="${COMPOSE_PROFILES:-}" IMAGE_REF="$image" "${compose[@]}" run --name "$name" --no-deps --volume /app/data "${workspace_mount[@]}" "${prepared_fixture_mount[@]}" \
    --volume "$root/verification:/verification:ro" \
    --entrypoint bash -e MEMORY_MODE="$mode" -e IMAGE_REF="$image" -e MEMORY_RESULT_PATH="$result_container_path" \
    -e EXPECTED_MEMORY_BYTES="$expected_memory" \
    -e EXPECTED_CRITICAL_COUNT="${EXPECTED_CRITICAL_COUNT:-}" \
    -e TRIVY_MODE="${TRIVY_MODE:-local}" -e TRIVY_SERVERS="${TRIVY_SERVERS:-}" \
    "$service" /verification/scripts/memory/container-runner.sh "$@"
  local run_status=$?
  set -e
  local state configured_memory configured_swap oom exit_code
  state="$(docker inspect --format '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.State.OOMKilled}} {{.State.ExitCode}}' "$name")"
  read -r configured_memory configured_swap oom exit_code <<<"$state"
  if docker cp "$name:$result_container_path" "$evidence_dir/$mode.json" >/dev/null 2>&1; then
    cat "$evidence_dir/$mode.json"
  fi
  printf '{"runnerExitCode":%s,"configuredMemory":%s,"configuredMemorySwap":%s,"oomKilled":%s,"containerExitCode":%s}\n' \
    "$run_status" "$configured_memory" "$configured_swap" "$oom" "$exit_code" >"$evidence_dir/$mode.container.json"
  docker cp "$name:/tmp/code-guardian-api.log" "$evidence_dir/$mode.api.log" >/dev/null 2>&1 || true
  docker cp "$name:/tmp/code-guardian-api-evidence.json" "$evidence_dir/$mode.api-client.json" >/dev/null 2>&1 || true
  docker cp "$name:/tmp/code-guardian-process-evidence.json" "$evidence_dir/$mode.process-monitor.json" >/dev/null 2>&1 || true
  docker cp "$name:/tmp/code-guardian-process-samples.jsonl" "$evidence_dir/$mode.process-samples.jsonl" >/dev/null 2>&1 || true
  docker cp "$name:/tmp/large-repository-facts.jsonl" "$evidence_dir/$mode.repository-facts.jsonl" >/dev/null 2>&1 || true
  if [[ "$mode" == "large-repository" ]]; then
    local workspace_source workspace_residue workspace_revision repository_path
    local workspace_apparent=0 workspace_allocated=0 workspace_files=0
    local workspace_available=false
    workspace_source="$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/workspace"}}{{.Source}}{{end}}{{end}}' "$name")"
    workspace_residue="${workspace_source:+$workspace_source/code-guardian}"
    if [[ -n "$workspace_residue" && -d "$workspace_residue" ]]; then
      workspace_available=true
      workspace_apparent="$(du -sb "$workspace_residue" | cut -f1)"
      workspace_allocated="$(du -sB1 "$workspace_residue" | cut -f1)"
      workspace_files="$(find "$workspace_residue" -type f -printf . | wc -c)"
      for repository_path in "$workspace_residue"/*/repository; do
        if [[ -d "$repository_path" ]]; then
          workspace_revision="$(git -C "$repository_path" rev-parse HEAD 2>/dev/null || true)"
          break
        fi
      done
    fi
    printf '{"available":%s,"workspaceSource":"%s","apparentBytes":%s,"allocatedBytes":%s,"regularFiles":%s,"revision":"%s"}\n' \
      "$workspace_available" "$workspace_source" "$workspace_apparent" "$workspace_allocated" "$workspace_files" "${workspace_revision:-}" \
      >"$evidence_dir/$mode.workspace-residue.json"
  fi
  remove_container "$name"
  if [[ "$configured_memory" != "$expected_memory" || "$configured_swap" != "$expected_memory" ]]; then
    echo "{\"mode\":\"$mode\",\"outcome\":\"failed\",\"correctness\":false,\"configuredMemory\":$configured_memory,\"configuredMemorySwap\":$configured_swap}" >&2
    return 1
  fi
  if [[ "$oom" == "true" ]]; then
    echo "{\"mode\":\"$mode\",\"outcome\":\"oom\",\"correctness\":false,\"exitCode\":$exit_code}" >&2
    return 1
  fi
  if [[ $run_status -ne 0 || "$exit_code" != "0" || ! -s "$evidence_dir/$mode.json" ]]; then
    echo "{\"mode\":\"$mode\",\"outcome\":\"failed\",\"correctness\":false,\"runnerExitCode\":$run_status,\"exitCode\":$exit_code}" >&2
    return 1
  fi
}

run_prepared_fixture() {
  local mode="$1"
  local service="$2"
  local expected_memory="$3"
  trap 'rm -f "$evidence_dir/code-guardian-525m-fixture.json"; remove_local_verification_volumes' EXIT
  generator_stats="$(docker run --rm --entrypoint node --volume "$evidence_dir:/fixture" \
    --volume "$root/verification:/verification:ro" "$image" \
    /verification/scripts/generate-fixture.ts /fixture/code-guardian-525m-fixture.json 525)"
  printf '%s\n' "$generator_stats"
  critical_count_pattern='"criticalCount":([0-9]+)'
  [[ "$generator_stats" =~ $critical_count_pattern ]]
  expected_critical_count="${BASH_REMATCH[1]}"
  if EXPECTED_CRITICAL_COUNT="$expected_critical_count" EXPECTED_MEMORY_BYTES="$expected_memory" \
    COMPOSE_PROFILES=verification COMPOSE_SERVICE="$service" TRIVY_MODE=local \
    run_workload "$mode" bash /verification/scripts/memory/prepared-fixture-workload.sh; then
    fixture_status=0
  else
    fixture_status=$?
  fi
  rm -f "$evidence_dir/code-guardian-525m-fixture.json"
  remove_local_verification_volumes
  trap - EXIT
  exit "$fixture_status"
}

case "${1:-}" in
  build)
    docker compose build app
    docker compose up -d --force-recreate --no-deps app
    ready=false
    for _ in $(seq 1 60); do
      if docker compose exec -T app curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
        ready=true
        break
      fi
      sleep 1
    done
    docker compose exec -T app git --version
    docker compose exec -T app trivy --version
    [[ "$ready" == "true" ]]
    docker compose exec -T app curl -fsS http://127.0.0.1:3000/ready
    docker compose down --remove-orphans
    ;;
  missing-accounting)
    name=code-guardian-memory-missing-accounting
    remove_container "$name"
    set +e
    docker compose run --name "$name" --no-deps --volume /app/data --volume /workspace --entrypoint bash \
      --volume "$root/verification:/verification:ro" \
      -e MEMORY_MODE=missing-accounting -e CGROUP_ROOT=/nonexistent \
      app /verification/scripts/memory/container-runner.sh true
    status=$?
    set -e
    docker cp "$name:/tmp/code-guardian-memory-evidence.json" "$evidence_dir/missing-accounting.json" >/dev/null
    remove_container "$name"
    [[ $status -ne 0 ]]
    grep -q '"outcome":"inconclusive"' "$evidence_dir/missing-accounting.json"
    cat "$evidence_dir/missing-accounting.json"
    ;;
  negative-control)
    name=code-guardian-memory-negative-control
    remove_container "$name"
    set +e
    docker compose run --name "$name" --no-deps --volume /app/data --volume /workspace \
      --entrypoint node -e NODE_OPTIONS=--max-old-space-size=512 app -e '
        const buffers = [];
        for (;;) {
          buffers.push(Buffer.alloc(16 * 1024 * 1024, 1));
        }
      '
    status=$?
    set -e
    state="$(docker inspect --format '{{.State.OOMKilled}} {{.State.ExitCode}}' "$name")"
    remove_container "$name"
    oom="${state%% *}"
    exit_code="${state##* }"
    if [[ $status -eq 0 || "$oom" != "true" || "$exit_code" == "0" ]]; then
      echo "{\"mode\":\"negative-control\",\"outcome\":\"failed\",\"oomKilled\":$oom,\"exitCode\":$exit_code}" >&2
      exit 1
    fi
    printf '{"mode":"negative-control","outcome":"passed","oomKilled":true,"exitCode":%s}\n' "$exit_code" | tee "$evidence_dir/negative-control.json"
    ;;
  limits)
    run_workload limits true
    ;;
  fixture)
    run_workload fixture bash /verification/scripts/memory/fixture-workload.sh
    ;;
  http-load)
    bash verification/scripts/memory/http-load-workload.sh
    ;;
  local)
    TRIVY_MODE=local run_workload local bash /verification/scripts/memory/api-workload.sh local
    ;;
  local-200m-scan)
    trap remove_local_verification_volumes EXIT
    COMPOSE_PROFILES=verification COMPOSE_SERVICE=local-200m TRIVY_MODE=local \
      run_workload local-200m-scan bash /verification/scripts/memory/api-workload.sh local
    ;;
  fixture-200m)
    run_prepared_fixture fixture-200m local-200m 200000000
    ;;
  local-256m-scan)
    trap remove_local_verification_volumes EXIT
    EXPECTED_MEMORY_BYTES=256000000 COMPOSE_PROFILES=verification COMPOSE_SERVICE=local-256m TRIVY_MODE=local \
      run_workload local-256m-scan bash /verification/scripts/memory/api-workload.sh local
    ;;
  fixture-256m)
    run_prepared_fixture fixture-256m local-256m 256000000
    ;;
  local-256m)
    "$0" local-256m-scan
    "$0" fixture-256m
    ;;
  local-200m)
    "$0" local-200m-scan
    "$0" fixture-200m
    ;;
  large-scan)
    TRIVY_MODE=local run_workload large-scan env EXPECTED_SCAN_COUNT=1 \
      REPOSITORY_URL="${LARGE_REPOSITORY_URL:-https://github.com/microsoft/vscode}" \
      bash /verification/scripts/memory/api-workload.sh local
    ;;
  large-repository)
    if [[ -n "${CGROUP_MEMORY_HIGH:-}" ]]; then
      : "${CGROUP_PARENT:?CGROUP_PARENT is required with CGROUP_MEMORY_HIGH}"
      : "${CGROUP_PARENT_PATH:?CGROUP_PARENT_PATH is required with CGROUP_MEMORY_HIGH}"
      if ! [[ "$CGROUP_MEMORY_HIGH" =~ ^[0-9]+$ ]] \
        || (( 10#$CGROUP_MEMORY_HIGH <= 0 || 10#$CGROUP_MEMORY_HIGH >= 200000000 )) \
        || ! [[ "$CGROUP_PARENT" =~ ^[a-zA-Z0-9_.-]+\.slice$ ]] \
        || [[ "$CGROUP_PARENT_PATH" != /sys/fs/cgroup/* || "$CGROUP_PARENT_PATH" == *..* ]] \
        || [[ -e "$CGROUP_PARENT_PATH" ]]; then
        echo "memory-high requires a new safe cgroup path, a .slice parent, and 0 < CGROUP_MEMORY_HIGH < 200000000" >&2
        exit 2
      fi
      export CGROUP_PARENT
      mkdir -p "$CGROUP_PARENT_PATH"
      printf '%s\n' "$CGROUP_MEMORY_HIGH" >"$CGROUP_PARENT_PATH/memory.high"
      trap 'rmdir "$CGROUP_PARENT_PATH" >/dev/null 2>&1 || true' EXIT
    fi
    clone_max_bytes="${CLONE_MAX_BYTES:-4294967296}"
    min_clone_bytes="${MIN_CLONE_BYTES:-1073741824}"
    if ! [[ "$clone_max_bytes" =~ ^[0-9]+$ && "$min_clone_bytes" =~ ^[0-9]+$ ]] \
      || (( ${#clone_max_bytes} > 16 || ${#min_clone_bytes} > 16 )) \
      || (( 10#$clone_max_bytes > 1099511627776 || 10#$min_clone_bytes > 1099511627776 )) \
      || (( 10#$clone_max_bytes < 10#$min_clone_bytes * 2 )); then
      echo "large-repository requires numeric clone limits no greater than 1 TiB, with CLONE_MAX_BYTES at least twice MIN_CLONE_BYTES" >&2
      exit 2
    fi
    CLONE_MAX_BYTES="$clone_max_bytes" TRIVY_MODE=local run_workload large-repository env EXPECTED_SCAN_COUNT=1 \
      REPOSITORY_URL="${LARGE_REPOSITORY_URL:-https://github.com/torvalds/linux}" \
      API_TIMEOUT_MS="${API_TIMEOUT_MS:-7200000}" API_PAGE_LIMIT="${API_PAGE_LIMIT:-500}" ALLOW_ZERO_CRITICAL=true \
      LARGE_REPOSITORY_DIAGNOSTICS=true MIN_CLONE_BYTES="$min_clone_bytes" \
      GIT_MEMORY_MITIGATION="${GIT_MEMORY_MITIGATION:-false}" \
      GIT_SPLIT_CHECKOUT="${GIT_SPLIT_CHECKOUT:-false}" \
      GIT_SINGLE_WORKER_CHECKOUT="${GIT_SINGLE_WORKER_CHECKOUT:-false}" \
      TRIVY_USE_FS_CACHE="${TRIVY_USE_FS_CACHE:-false}" \
      TRIVY_SKIP_GIT_DIR="${TRIVY_SKIP_GIT_DIR:-false}" \
      TRIVY_TWO_STAGE="${TRIVY_TWO_STAGE:-false}" \
      PROCESS_SAMPLES="${PROCESS_SAMPLES:-false}" \
      EVICT_PAGE_CACHE="${EVICT_PAGE_CACHE:-false}" \
      bash /verification/scripts/memory/api-workload.sh local
    ;;
  server)
    docker compose --profile server up -d --force-recreate --no-build trivy-server
    trap 'docker compose stop trivy-server >/dev/null 2>&1 || true; docker compose rm -f trivy-server >/dev/null 2>&1 || true' EXIT
    TRIVY_MODE=server TRIVY_SERVERS=http://trivy-server:4954 \
      run_workload server bash /verification/scripts/memory/api-workload.sh server
    ;;
  scanner-failure)
    run_workload scanner-failure bash /verification/scripts/memory/failure-workload.sh scanner
    ;;
  clone-limit)
    CLONE_MAX_BYTES=1048576 run_workload clone-limit bash /verification/scripts/memory/failure-workload.sh clone-limit
    ;;
  disk-full)
    COMPOSE_PROFILES=verification COMPOSE_SERVICE=disk-full \
      RESULT_CONTAINER_PATH=/app/data/memory-evidence.json \
      run_workload disk-full bash /verification/scripts/memory/failure-workload.sh preparation
    ;;
  failures)
    "$0" scanner-failure
    "$0" clone-limit
    "$0" disk-full
    ;;
  all)
    "$0" missing-accounting
    "$0" negative-control
    "$0" http-load
    "$0" fixture
    "$0" local
    "$0" server
    "$0" failures
    ;;
  *)
    echo 'usage: verification/scripts/memory/verify-wsl.sh build|missing-accounting|negative-control|limits|http-load|fixture|local|local-200m|local-200m-scan|fixture-200m|local-256m|local-256m-scan|fixture-256m|large-scan|large-repository|server|clone-limit|failures|all' >&2
    exit 2
    ;;
esac
