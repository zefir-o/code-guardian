#!/usr/bin/env bash
set -euo pipefail
parent=/sys/fs/cgroup/code.slice/code-guardian.slice/code-guardian-test.slice
name=code-guardian-cgroup-test
image=code-guardian:node24.14.1-trivy0.77.0

docker rm -f "$name" >/dev/null 2>&1 || true
mkdir -p "$parent"
echo 150000000 >"$parent/memory.high"
docker run -d --name "$name" --cgroup-parent=code-guardian-test.slice \
  --entrypoint sleep "$image" 60 >/dev/null
pid="$(docker inspect --format '{{.State.Pid}}' "$name")"
printf 'pid=%s\n' "$pid"
cat "/proc/$pid/cgroup"
printf 'parent_current='
cat "$parent/memory.current"
printf 'parent_children='
find "$parent" -mindepth 1 -maxdepth 1 -type d -printf '%f '
printf '\n'
docker rm -f "$name" >/dev/null
rmdir "$parent" 2>/dev/null || true
