#!/usr/bin/env bash
set -euo pipefail

fixture=/fixture/trivy-fixture.json
workdir=/tmp/code-guardian-prepared-fixture-check
log="$workdir/self-test.log"
expected="${EXPECTED_CRITICAL_COUNT:?prepared fixture critical count is required}"
[[ "$expected" =~ ^[0-9]+$ ]]
[[ -r "$fixture" ]]
fixture_bytes="$(stat -c %s "$fixture")"
(( fixture_bytes >= 500 * 1024 * 1024 ))
rm -rf "$workdir"
mkdir -p "$workdir"

peak_path=/sys/fs/cgroup/memory.peak
current_path=/sys/fs/cgroup/memory.current
if [[ ! -r "$peak_path" ]]; then
  peak_path=/sys/fs/cgroup/memory.max_usage_in_bytes
  current_path=/sys/fs/cgroup/memory.usage_in_bytes
fi
peak_before="$(<"$peak_path")"
current_before="$(<"$current_path")"
node /verification/src/cli-self-test.ts "$fixture" 2>&1 | tee "$log"
peak_after="$(<"$peak_path")"

actual="$(SELF_TEST_LOG="$log" node -e '
  const lines = require("node:fs").readFileSync(process.env.SELF_TEST_LOG, "utf8").trim().split("\n");
  for (const line of lines) {
    try {
      const entry = JSON.parse(line);
      if (entry.msg === "fixture memory self-test completed") {
        process.stdout.write(String(entry.stored));
        process.exit(0);
      }
    } catch {}
  }
  process.exit(1);
')"
[[ "$actual" == "$expected" ]]
rm -rf "$workdir"
[[ ! -e "$workdir" ]]
if compgen -G '/workspace/code-guardian-self-test-*' >/dev/null; then
  echo 'temporary self-test database remains' >&2
  exit 1
fi
printf '{"workload":"prepared-fixture","fixtureBytes":%s,"criticalCount":%s,"persistedCount":%s,"status":"Finished","peakBeforeSelfTestBytes":%s,"currentBeforeSelfTestBytes":%s,"peakAfterSelfTestBytes":%s,"cleanup":true}\n' \
  "$fixture_bytes" "$expected" "$actual" "$peak_before" "$current_before" "$peak_after"
