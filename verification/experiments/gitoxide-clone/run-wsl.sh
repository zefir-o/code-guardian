#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
experiment="$root/verification/experiments/gitoxide-clone"
evidence_dir="${EVIDENCE_DIR:-$root/tmp/memory-evidence/gitoxide-linux-100m}"
image=code-guardian-gitoxide-clone:experiment
name=code-guardian-gitoxide-linux-experiment
limit_bytes="${LIMIT_BYTES:-100000000}"
low_memory="${GITOXIDE_LOW_MEMORY:-false}"
case "$limit_bytes" in
  *[!0-9]*|'') printf 'LIMIT_BYTES must be a positive integer\n' >&2; exit 2 ;;
esac
case "$low_memory" in
  true|false) ;;
  *) printf 'GITOXIDE_LOW_MEMORY must be true or false\n' >&2; exit 2 ;;
esac
mkdir -p "$evidence_dir"
rm -f "$evidence_dir/result.json" "$evidence_dir/clone.log" \
  "$evidence_dir/run.log" "$evidence_dir/container.json"

remove_container() {
  docker rm -f -v "$name" >/dev/null 2>&1 || true
}
remove_container
trap remove_container EXIT

docker build -t "$image" "$experiment"
set +e
timeout 540s docker run --name "$name" \
  --memory "$limit_bytes" --memory-swap "$limit_bytes" \
  -e EXPECTED_LIMIT_BYTES="$limit_bytes" \
  -e GITOXIDE_LOW_MEMORY="$low_memory" \
  --volume /work \
  --volume "$evidence_dir:/evidence" \
  --volume "$experiment:/experiment:ro" \
  --entrypoint /bin/sh \
  "$image" /experiment/run-container.sh >"$evidence_dir/run.log" 2>&1
run_status=$?
set -e

state="$(docker inspect --format '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.State.OOMKilled}} {{.State.ExitCode}}' "$name")"
read -r configured_memory configured_swap oom exit_code <<<"$state"
printf '{"runnerExitCode":%s,"configuredMemory":%s,"configuredMemorySwap":%s,"oomKilled":%s,"containerExitCode":%s}\n' \
  "$run_status" "$configured_memory" "$configured_swap" "$oom" "$exit_code" \
  >"$evidence_dir/container.json"
cat "$evidence_dir/container.json"
if [[ -s "$evidence_dir/result.json" ]]; then
  cat "$evidence_dir/result.json"
else
  cat "$evidence_dir/run.log" >&2
fi

remove_container
trap - EXIT
[[ "$configured_memory" == "$limit_bytes" && "$configured_swap" == "$limit_bytes" ]]
[[ "$oom" == "false" ]]
[[ $run_status -eq 0 && "$exit_code" == "0" && -s "$evidence_dir/result.json" ]]
