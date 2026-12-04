#!/usr/bin/env bash
set -euo pipefail

workdir=/tmp/code-guardian-fixture-check
fixture="$workdir/trivy-fixture.json"
log="$workdir/self-test.log"
rm -rf "$workdir"
mkdir -p "$workdir"

peak_path=/sys/fs/cgroup/memory.peak
current_path=/sys/fs/cgroup/memory.current
if [[ ! -r "$peak_path" ]]; then
  peak_path=/sys/fs/cgroup/memory.max_usage_in_bytes
  current_path=/sys/fs/cgroup/memory.usage_in_bytes
fi
stat_path=/sys/fs/cgroup/memory.stat
generator_stats="$(node /verification/scripts/generate-fixture.ts "$fixture" 525)"
printf '%s\n' "$generator_stats"
generation_peak="$(<"$peak_path")"
generation_current="$(<"$current_path")"
generation_anon="$(awk '$1 == "anon" { print $2 }' "$stat_path")"
generation_file="$(awk '$1 == "file" { print $2 }' "$stat_path")"
expected="$(GENERATOR_STATS="$generator_stats" node -e 'process.stdout.write(String(JSON.parse(process.env.GENERATOR_STATS).criticalCount))')"
node /verification/src/cli-self-test.ts "$fixture" 2>&1 | tee "$log"
self_test_peak="$(<"$peak_path")"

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
fixture_bytes="$(stat -c %s "$fixture")"
(( fixture_bytes >= 500 * 1024 * 1024 ))
rm -rf "$workdir"
[[ ! -e "$workdir" ]]
if compgen -G '/workspace/code-guardian-self-test-*' >/dev/null; then
  echo 'temporary self-test database remains' >&2
  exit 1
fi
printf '{"workload":"fixture","fixtureBytes":%s,"criticalCount":%s,"persistedCount":%s,"status":"Finished","peakAfterGenerationBytes":%s,"currentAfterGenerationBytes":%s,"anonymousAfterGenerationBytes":%s,"fileCacheAfterGenerationBytes":%s,"peakAfterSelfTestBytes":%s,"cleanup":true}\n' \
  "$fixture_bytes" "$expected" "$actual" "$generation_peak" "$generation_current" "$generation_anon" "$generation_file" "$self_test_peak"
