#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$root"
evidence_dir="${EVIDENCE_DIR:-$root/tmp/memory-evidence}"
image=code-guardian:node24.14.1-trivy0.77.0
project=code-guardian-memory-http-load
network=code-guardian-memory-http-load
name="$project-app-1"
expected_limit=200000000
expected_jobs=10001
mkdir -p "$evidence_dir"
rm -f "$evidence_dir/http-load.json" "$evidence_dir/http-load-client.json" "$evidence_dir/http-load-client-error.log" "$evidence_dir/http-load-database.json"

cleanup() {
  status=$?
  if [[ $status -ne 0 ]]; then
    docker inspect "$name" --format '{{json .State}}' || true
    docker exec "$name" sh -c 'cat /sys/fs/cgroup/memory.peak 2>/dev/null; cat /sys/fs/cgroup/memory.current 2>/dev/null' || true
    docker logs --tail 30 "$name" || true
    if [[ -f "$evidence_dir/http-load-client-error.log" ]]; then
      cat "$evidence_dir/http-load-client-error.log" >&2 || true
    fi
  fi
  docker compose -p "$project" down -v --remove-orphans >/dev/null 2>&1 || true
  return "$status"
}
trap cleanup EXIT

docker compose -p "$project" down -v --remove-orphans >/dev/null 2>&1 || true
APP_NETWORK="$network" APP_PORT=0 TRIVY_MODE=server TRIVY_SERVERS=http://127.0.0.1:1 LOG_LEVEL=error \
  docker compose -p "$project" up -d --no-deps --force-recreate app
ready=false
for _ in $(seq 1 60); do
  if docker compose -p "$project" exec -T app curl -fsS http://127.0.0.1:3000/ready >/dev/null 2>&1; then
    ready=true
    break
  fi
  sleep 1
done
[[ "$ready" == true ]]

docker run --rm --network "$network" \
  --volume "$root/verification/scripts/memory/http-load-client.mjs:/tmp/http-load-client.mjs:ro" \
  "$image" node --max-old-space-size=256 --max-semi-space-size=1 /tmp/http-load-client.mjs \
    >"$evidence_dir/http-load-client.json" 2>"$evidence_dir/http-load-client-error.log"

docker compose -p "$project" exec -T -e EXPECTED_JOB_COUNT="$expected_jobs" app node -e '
  (async () => {
    const { createSqliteDatabase } = await import("/app/dist/infrastructure/persistence/create-sqlite-database.js");
    const database = createSqliteDatabase();
    try {
      const jobs = Number(database.get(`SELECT COUNT(*) AS "count" FROM "jobs"`)?.count ?? 0);
      const queuedEvents = Number(database.get(`SELECT COUNT(*) AS "count" FROM "job_events" WHERE "status" = ?`, ["Queued"])?.count ?? 0);
      const expected = Number(process.env.EXPECTED_JOB_COUNT);
      if (jobs !== expected || queuedEvents !== expected) {
        throw new Error(`expected ${expected} jobs and Queued events, received ${jobs} and ${queuedEvents}`);
      }
      console.log(JSON.stringify({ jobs, queuedEvents }));
    } finally {
      await database.close();
    }
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
' >"$evidence_dir/http-load-database.json"

state="$(docker inspect "$name" --format '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.State.OOMKilled}} {{.State.Running}}')"
read -r configured_memory configured_swap oom running <<<"$state"
[[ "$configured_memory" == "$expected_limit" && "$configured_swap" == "$expected_limit" ]]
[[ "$oom" == false && "$running" == true ]]
page_size="$(getconf PAGE_SIZE)"
expected_effective_limit=$((expected_limit / page_size * page_size))
read_memory_accounting() {
  local values
  for _ in $(seq 1 30); do
    if values="$(docker compose -p "$project" exec -T app sh -c '
      IFS= read -r limit </sys/fs/cgroup/memory.max
      IFS= read -r peak </sys/fs/cgroup/memory.peak
      printf "%s %s\n" "$limit" "$peak"
    ' 2>/dev/null)"; then
      printf '%s\n' "$values"
      return 0
    fi
    sleep 1
  done
  return 1
}
accounting="$(read_memory_accounting)"
read -r limit_bytes peak_bytes <<<"$accounting"
[[ "$limit_bytes" == "$expected_effective_limit" ]]
[[ "$peak_bytes" =~ ^[0-9]+$ ]]
(( peak_bytes <= limit_bytes ))
headroom_bytes=$((limit_bytes - peak_bytes))
client_evidence="$(<"$evidence_dir/http-load-client.json")"
database_evidence="$(<"$evidence_dir/http-load-database.json")"
printf '{"schemaVersion":1,"mode":"http-load","outcome":"passed","correctness":true,"configuredLimitBytes":%s,"limitBytes":%s,"peakBytes":%s,"headroomBytes":%s,"oomKilled":false,"client":%s,"database":%s}\n' \
  "$expected_limit" "$limit_bytes" "$peak_bytes" "$headroom_bytes" "$client_evidence" "$database_evidence" \
  | tee "$evidence_dir/http-load.json"
