#!/bin/sh
set -eu

repository=/work/linux
result=/evidence/result.json
peak_path=/sys/fs/cgroup/memory.peak
limit_path=/sys/fs/cgroup/memory.max
expected_limit="${EXPECTED_LIMIT_BYTES:-100000000}"
profile="${GIT_PROFILE:-restrictive}"
minimum_bytes=1073741824
case "$profile" in
  restrictive)
    pack_window_memory=1m
    pack_delta_cache=1m
    packed_window=4k
    packed_limit=8m
    delta_base_cache=1m
    ;;
  ultra)
    pack_window_memory=1
    pack_delta_cache=1
    packed_window=1k
    packed_limit=1m
    delta_base_cache=1
    ;;
  *) printf 'invalid GIT_PROFILE\n' >&2; exit 2 ;;
esac

write_result() {
  outcome=$1
  correctness=$2
  clone_exit=$3
  apparent_bytes=$4
  regular_files=$5
  revision=$6
  shallow=$7
  git_version=$8
  elapsed_ms=$9
  peak_bytes=$(cat "$peak_path")
  limit_bytes=$(cat "$limit_path")
  printf '{"schemaVersion":1,"experiment":"git-restrictive-shallow-clone","profile":"%s","outcome":"%s","correctness":%s,"cloneExitCode":%s,"repository":"torvalds/linux","revision":"%s","shallow":%s,"gitVersion":"%s","apparentBytes":%s,"regularFiles":%s,"elapsedMs":%s,"configuredLimitBytes":%s,"limitBytes":%s,"peakBytes":%s,"headroomBytes":%s}\n' \
    "$profile" "$outcome" "$correctness" "$clone_exit" "$revision" "$shallow" "$git_version" \
    "$apparent_bytes" "$regular_files" "$elapsed_ms" "$expected_limit" "$limit_bytes" \
    "$peak_bytes" "$((limit_bytes - peak_bytes))" >"$result"
  cat "$result"
}

page_size=$(getconf PAGE_SIZE)
case "$expected_limit" in
  *[!0-9]*|'') printf 'invalid memory limit\n' >&2; exit 2 ;;
esac
expected_effective_limit=$((expected_limit / page_size * page_size))
actual_limit=$(cat "$limit_path")
if [ "$actual_limit" -ne "$expected_effective_limit" ]; then
  printf 'unexpected cgroup limit: %s (expected %s)\n' "$actual_limit" "$expected_effective_limit" >&2
  exit 2
fi
if [ "$(cat /sys/fs/cgroup/memory.swap.max)" != "0" ]; then
  printf 'swap is not disabled\n' >&2
  exit 2
fi

git_version=$(git --version)
git_version=${git_version#git version }
printf 'gitVersion=%s\nprofile=%s\n' "$git_version" "$profile" >/evidence/clone.log
started_ns=$(date +%s%N)
set +e
GIT_TERMINAL_PROMPT=0 GIT_ASKPASS= SSH_ASKPASS= git \
  -c credential.helper= \
  -c core.askPass= \
  -c pack.threads=1 \
  -c pack.window=1 \
  -c "pack.windowMemory=$pack_window_memory" \
  -c "pack.deltaCacheSize=$pack_delta_cache" \
  -c "core.packedGitWindowSize=$packed_window" \
  -c "core.packedGitLimit=$packed_limit" \
  -c "core.deltaBaseCacheLimit=$delta_base_cache" \
  -c core.bigFileThreshold=1m \
  -c checkout.workers=1 \
  clone --depth 1 --single-branch --no-tags -- \
  https://github.com/torvalds/linux "$repository" >>/evidence/clone.log 2>&1
clone_exit=$?
set -e
finished_ns=$(date +%s%N)
elapsed_ms=$(((finished_ns - started_ns) / 1000000))

revision=
shallow=0
if [ "$clone_exit" -eq 0 ]; then
  revision=$(git -C "$repository" rev-parse HEAD 2>/dev/null || true)
  if [ "$(git -C "$repository" rev-parse --is-shallow-repository 2>/dev/null || true)" = "true" ]; then
    shallow=1
  fi
fi

apparent_bytes=0
regular_files=0
if [ -d "$repository" ]; then
  apparent_bytes=$(du -sb "$repository" | cut -f1)
  regular_files=$(find "$repository" -type f -printf . | wc -c)
fi

if [ "$clone_exit" -ne 0 ]; then
  write_result failed false "$clone_exit" "$apparent_bytes" "$regular_files" "$revision" "$shallow" "$git_version" "$elapsed_ms"
  exit 1
fi
case "$revision" in
  *[!0-9a-f]*|'') write_result failed false 0 "$apparent_bytes" "$regular_files" "$revision" "$shallow" "$git_version" "$elapsed_ms"; exit 1 ;;
esac
if [ "${#revision}" -ne 40 ] || [ "$shallow" != "1" ]; then
  write_result failed false 0 "$apparent_bytes" "$regular_files" "$revision" "$shallow" "$git_version" "$elapsed_ms"
  exit 1
fi
if [ "$apparent_bytes" -lt "$minimum_bytes" ]; then
  write_result failed false 0 "$apparent_bytes" "$regular_files" "$revision" "$shallow" "$git_version" "$elapsed_ms"
  exit 1
fi

peak_bytes=$(cat "$peak_path")
if [ "$peak_bytes" -gt "$actual_limit" ]; then
  write_result limit_exceeded false 0 "$apparent_bytes" "$regular_files" "$revision" "$shallow" "$git_version" "$elapsed_ms"
  exit 1
fi
write_result passed true 0 "$apparent_bytes" "$regular_files" "$revision" "$shallow" "$git_version" "$elapsed_ms"
