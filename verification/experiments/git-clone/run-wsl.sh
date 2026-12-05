#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
experiment="$root/verification/experiments/git-clone"
evidence_dir="${EVIDENCE_DIR:-$root/tmp/memory-evidence/git-linux-100m-restrictive}"
image=code-guardian-git-clone:experiment
name=code-guardian-git-linux-experiment
limit_bytes="${LIMIT_BYTES:-100000000}"
profile="${GIT_PROFILE:-restrictive}"
case "$limit_bytes" in
  *[!0-9]*|'') printf 'LIMIT_BYTES must be a positive integer\n' >&2; exit 2 ;;
esac
case "$profile" in
  restrictive|ultra) ;;
  *) printf 'GIT_PROFILE must be restrictive or ultra\n' >&2; exit 2 ;;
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
  -e GIT_PROFILE="$profile" \
  --volume /work \
  --volume "$evidence_dir:/evidence" \
  "$image" >"$evidence_dir/run.log" 2>&1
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
