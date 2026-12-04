import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";

test("WSL wrapper has valid syntax and observes an existing target without application lifecycle commands", async () => {
  const path = "scripts/benchmark/verify-wsl.sh";
  const syntax = spawnSync("bash", ["-n", path], { encoding: "utf8" });
  assert.equal(syntax.status, 0, syntax.stderr);
  const script = await readFile(path, "utf8");
  assert.match(script, /app_compose=\(docker compose -f .*docker-compose\.yml/);
  assert.match(script, /benchmark_compose=\(docker compose -f .*docker-compose\.benchmark\.yml/);
  assert.doesNotMatch(script, /"\$\{app_compose\[\]\}"\s+(up|down|kill|restart)/);
  assert.match(script, /an existing application container is required/);
  assert.match(script, /BENCHMARK_RESOURCE_SAMPLER_STDIN=1/);
  assert.match(script, /app sh -c/);
  assert.match(script, /sampler-pid=%s/);
  assert.match(script, /kill -TERM '\$sampler_container_pid'/);
  assert.match(script, /samples\.jsonl/);
  assert.match(script, /benchmark-drain-samples\.ts/);
  assert.match(script, /resume\|report\|compare\|corpus\|help/);
  assert.match(script, /app_database_fingerprint/);
  assert.doesNotMatch(script, /\/app\/data\/benchmark-samples/);
  assert.doesNotMatch(script, /kill app/);
});

test("target failure uses an unreachable target and benchmark Compose has only independent read-only evidence mounts", async () => {
  const script = await readFile("scripts/benchmark/verify-wsl.sh", "utf8");
  assert.match(script, /BENCHMARK_TARGET=http:\/\/127\.0\.0\.1:1/);
  assert.match(script, /cleanup_project/);
  const compose = await readFile(resolve("..", "docker-compose.benchmark.yml"), "utf8");
  assert.doesNotMatch(compose, /app-data|depends_on|\/app\/data/);
  assert.match(compose, /benchmark-data:\/bench\/data/);
  assert.match(compose, /:\/evidence:ro/);
  assert.match(compose, /mem_limit: 536870912/);
  assert.match(compose, /memswap_limit: 536870912/);
});

test("final memory verdict uses one-shot fail-fast resource evidence finalization", async () => {
  const script = await readFile("scripts/benchmark/verify-wsl.sh", "utf8");
  const preserveStart = script.indexOf("preserve_evidence() {");
  const preserveEnd = script.indexOf("\ncleanup() {", preserveStart);
  const preserve = script.slice(preserveStart, preserveEnd);
  assert.match(preserve, /if \[\[ "\$evidence_preserved" == "true" \]\]; then/);
  assert.match(preserve, /evidence_preserved=true/);
  assert.ok(preserve.indexOf("  stop_sampler") < preserve.indexOf("benchmark-drain-samples.ts"));
  assert.match(preserve, /if ! "\$\{benchmark_compose\[@\]\}" run[\s\S]*benchmark-drain-samples\.ts[\s\S]*drain-error\.log"; then/);
  assert.match(preserve, /elif ! "\$\{benchmark_compose\[@\]\}" run[\s\S]*benchmark\.ts report[\s\S]*report-error\.log"; then/);
  assert.doesNotMatch(preserve, /drain-error\.log" \|\| true/);
  assert.doesNotMatch(preserve, /report-error\.log" \|\| true/);
  assert.equal(script.match(/benchmark-drain-samples\.ts/g)?.length, 1);
  assert.equal(script.match(/benchmark\.ts report --run/g)?.length, 1);

  const runStatus = script.indexOf("run_status=$?");
  const finalize = script.indexOf("if ! preserve_evidence; then", runStatus);
  const verdict = script.indexOf('grep -q \'"verdict": "limit-exceeded"\' "$evidence_dir/report.json"', runStatus);
  assert.ok(runStatus >= 0 && finalize > runStatus && verdict > finalize);
  assert.doesNotMatch(script, /"verdict": "limit-exceeded"[^\n]*output\.json/);
  assert.match(script, /"verdict": "inconclusive"[^\n]*report\.json/);
  assert.match(script, /expect_run_report=false/);
  assert.match(script, /\$expect_run_report" == "true" && ! -s "\$evidence_dir\/report\.json"/);
  const cleanup = script.slice(script.indexOf("cleanup() {"), script.indexOf("trap cleanup EXIT"));
  assert.match(cleanup, /if ! preserve_evidence; then[\s\S]*status=1/);
});

test("benchmark cleanup rejects the application project and verifies ownership before down", async () => {
  const script = await readFile("scripts/benchmark/verify-wsl.sh", "utf8");
  assert.match(script, /if \[\[ "\$project" == "\$app_project" \]\]; then/);
  assert.match(script, /require_distinct_projects \|\| exit 2/);
  const down = script.indexOf('down --remove-orphans');
  const ownership = script.indexOf("verify_benchmark_ownership || return 1");
  assert.ok(ownership >= 0 && ownership < down);
  assert.match(script, /label=com\.docker\.compose\.project=\$project/);
  assert.match(script, /com\.docker\.compose\.project\.config_files/);
  assert.match(script, /com\.docker\.compose\.service/);
  assert.match(script, /\$config_files" != \*\/docker-compose\.benchmark\.yml/);
  assert.match(script, /\$service" != "benchmark"/);
  assert.match(script, /com\.docker\.compose\.volume/);
  assert.match(script, /\$volume_name" != "benchmark-data"/);
});

test("matching Compose project names exit before any Docker invocation", () => {
  const result = spawnSync("bash", ["-c", `
    MOCK_DOCKER_LOG="$(mktemp)"
    export MOCK_DOCKER_LOG
    trap 'rm -f "$MOCK_DOCKER_LOG"' EXIT
    docker() {
      printf '%s\\n' "$*" >>"$MOCK_DOCKER_LOG"
      return 97
    }
    export -f docker
    APP_COMPOSE_PROJECT=code-guardian BENCHMARK_COMPOSE_PROJECT=code-guardian \
      bash scripts/benchmark/verify-wsl.sh cleanup
    status=$?
    if [[ -s "$MOCK_DOCKER_LOG" ]]; then
      printf 'Docker was unexpectedly invoked:\\n' >&2
      cat "$MOCK_DOCKER_LOG" >&2
      exit 98
    fi
    exit "$status"
  `], { encoding: "utf8" });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /benchmark and application Compose project names must differ/);
});

test("application Compose forwards API authentication and the container database URL", async () => {
  const compose = await readFile(resolve("..", "docker-compose.yml"), "utf8");
  assert.match(compose, /API_TOKEN: \$\{API_TOKEN:-\}/);
  assert.match(compose, /CODE_GUARDIAN_DATABASE_URL: \$\{CODE_GUARDIAN_DATABASE_URL:-file:\/app\/data\/code-guardian\.db\}/);
});
