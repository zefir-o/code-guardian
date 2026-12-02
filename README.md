# Code Guardian

Code Guardian is an asynchronous Node.js/TypeScript backend that clones GitHub repositories, runs Trivy, streams the JSON report, and stores only `CRITICAL` vulnerabilities. It uses Fastify for HTTP, SQLite through Prisma for durable jobs and findings, and `stream-json` for bounded-memory report processing.

## Requirements

- Node.js 20 or later (tested with Node.js 24)
- npm
- Git on `PATH`
- Trivy **0.77.x** on `PATH` for local mode

Pin Trivy to a reviewed 0.77.x release; do not install `latest`. The pin follows the March 2026 supply-chain incident involving malicious Trivy v0.69.4 ([GHSA-69fq-xp46-6x23](https://github.com/advisories/GHSA-69fq-xp46-6x23)). Download release archives from the [Trivy releases page](https://github.com/aquasecurity/trivy/releases) and verify the release checksum before adding the binary to `PATH`.

For example, on 64-bit Windows, download `trivy_0.77.0_windows-64bit.zip` from the v0.77.0 release, verify its SHA-256 checksum against `trivy_0.77.0_checksums.txt`, extract it, and add the extraction directory to `PATH`.

## Install and run

The application package and Docker build context live in `app/`. Run local npm commands from that directory:

```sh
cd app
npm ci
npm run prisma:deploy
npm run build
trivy --version
npm start
```

The server listens on `0.0.0.0:3000` by default. Prisma applies the committed migration to `app/data/code-guardian.db`; the `app/data/` directory is local runtime state and is not committed.

For development with automatic reloads from `app/`:

```sh
npm run dev
```

## Constrained Docker runtime

`app/Dockerfile` uses `node:24.14.1-bookworm-slim`, installs Git and curl, downloads Trivy **0.77.0** with SHA-256 verification against the release checksums, generates Prisma Client, compiles the service, and preloads the vulnerability and Java databases. Compose uses `./app` as the build context, so repository documentation, OpenSpec files, and other root-level tooling are not part of the application build. The container applies committed migrations and runs as the non-root `node` user. Containerized scans use the image's Git and Trivy, not host installations.

The Compose application uses:

- `mem_limit: 200000000` and `memswap_limit: 200000000` (no swap);
- `SCAN_WORKERS=1`;
- `NODE_OPTIONS=--max-old-space-size=64`;
- `TRIVY_SKIP_DB_UPDATE=true` and `TRIVY_SKIP_JAVA_DB_UPDATE=true` because the databases are already in the image.

The numeric value is intentional: Compose `200m` means 200 MiB (209,715,200 bytes), whereas this configuration requests exactly 200,000,000 bytes. On the measured 4,096-byte-page WSL kernel, the effective cgroup limit is rounded down to **199,999,488 bytes**. The harness verifies both Docker's exact configured values and the effective limit. Rebuild the image to refresh its vulnerability databases; non-container local scans retain Trivy's normal update behavior.

### Build and run through WSL

From the repository checkout in WSL Ubuntu:

```sh
wsl.exe -d Ubuntu
cd /path/to/code-guardian
bash app/scripts/memory/verify-wsl.sh build
docker compose up -d app
curl http://localhost:3000/ready
```

For a checkout at another location, change only the mounted repository path. The `build` command builds through Compose, starts a fresh application, checks `/ready`, runs `git --version` and `trivy --version` inside it, and stops it. The subsequent `up` starts the normal local-mode service on port 3000.

### Whole-container acceptance

Run the complete suite through WSL after building:

```sh
bash app/scripts/memory/verify-wsl.sh all
```

Individual commands are `missing-accounting`, `negative-control`, `limits`, `fixture`, `local`, `server`, and `failures`. Results are written as structured JSON under `tmp/memory-evidence/`. Every positive workload runs in a fresh container with an anonymous database volume. The runner uses cgroup v2 `memory.max`, `memory.swap.max`, and `memory.peak`, with v1 limit/swap/`memory.max_usage_in_bytes` fallbacks. Docker's OOM and exit state are checked on the host. Missing accounting, incorrect enforcement, OOM, a peak above the effective limit, incorrect results, and incomplete cleanup all fail.

The fixture command generates and parses a 525 MiB report using Node 24 directly, then removes the fixture and verifies temporary database cleanup. `local` and `server` each submit two real OWASP NodeGoat scans, require immediate `Queued` responses, poll to `Finished`, reject non-CRITICAL findings, and verify one active pipeline and one managed Git/Trivy subprocess. Git's internal helper processes are counted separately. `failures` verifies `SCAN_FAILED` with a deliberately failing Trivy executable and `WORKSPACE_PREPARATION_FAILED` with a profiled 1 MiB `/tmp` filesystem.

For a manually managed server-mode run:

```sh
docker compose --profile server up -d trivy-server
TRIVY_MODE=server TRIVY_SERVERS=http://trivy-server:4954 docker compose up -d app
```

The `trivy-server` container is outside the application's memory limit. Only the application, Git, Trivy client, and verification helpers are included in the application's peak; server memory is neither included nor claimed.

### Measured evidence

Measured on 2026-12-02 with Docker Server 29.7.2, Compose 5.5.0, Node 24.14.1, Git 2.39.5, Prisma 6.19.0, and Trivy 0.77.0. The NodeGoat HEAD was `c5cb68a7084e4ae7dcc60e6a98768720a81841e8`; each API workload returned 12 CRITICAL findings per scan. The image contained vulnerability DB 2 updated at `2026-12-02T19:16:36Z` and Java DB 1 updated at `2026-12-02T01:00:23Z`.

| Workload | Correctness | Whole-container peak | Headroom from 199,999,488 bytes |
| --- | --- | ---: | ---: |
| 525 MiB fixture (550,505,078 bytes; 16,421 findings) | 16,421 parsed = 16,421 persisted; Finished; cleanup | 199,999,488 bytes | 0 bytes |
| Two local NodeGoat scans | 12 CRITICAL each; cleanup; one active pipeline | 126,439,424 bytes | 73,560,064 bytes |
| Two server-mode NodeGoat scans | 12 CRITICAL each; cleanup; one active pipeline | 152,289,280 bytes | 47,710,208 bytes |
| Deliberate over-limit allocation | OOM-killed; rejected | exit 137 | not applicable |

The fixture peak includes filesystem page cache: after generation, the measured cgroup contained 757,760 anonymous bytes and 164,589,568 file-cache bytes. Its zero headroom is therefore not substituted with a final-RSS claim. The local baseline before database preloading peaked at 204,611,584 bytes and failed; the final preloaded configuration passed as shown above. A 32 MiB V8 cap was also rejected because Prisma migrations exhausted its heap.

These are reproducible results for the stated workloads and configuration, not a guarantee for arbitrary repositories or pathological JSON tokens. The separate 150 MiB self-test below constrains V8 old space only; it is not total-memory compliance evidence. Rerun and refresh this table after material runtime, scanner, worker, or report-processing changes.

## API

Submit a repository:

```sh
curl -i -X POST http://localhost:3000/api/scan \
  -H 'content-type: application/json' \
  -d '{"repositoryUrl":"https://github.com/OWASP/NodeGoat"}'
```

A valid submission returns HTTP 202 immediately:

```json
{"scanId":"<uuid>","status":"Queued"}
```

Poll the result:

```sh
curl http://localhost:3000/api/scan/<uuid>
```

The status is exactly one of `Queued`, `Scanning`, `Finished`, or `Failed`. Failed results include a stable `errorCode` and human-readable `error`, for example:

```json
{"scanId":"<uuid>","status":"Failed","errorCode":"CLONE_TIMEOUT","error":"repository clone timed out after 300000 ms"}
```

The failure codes are `CLONE_TIMEOUT`, `CLONE_FAILED`, `SCAN_TIMEOUT`, `SCAN_FAILED`, `REPORT_PROCESSING_FAILED`, `WORKSPACE_PREPARATION_FAILED`, `WORKSPACE_CLEANUP_FAILED`, `SCAN_ABORTED`, `SERVICE_RESTARTED`, and `SELF_TEST_FAILED`. Non-failed results omit both failure fields. Finished results include `criticalVulnerabilities`; every finding has `VulnerabilityID`, `PkgName`, `InstalledVersion`, `FixedVersion`, `Title`, and `Severity`.

Other endpoints:

- `GET /health`: process liveness; always public.
- `GET /ready`: database and worker readiness; returns 503 while shutting down or when the database is unavailable.

When `API_TOKEN` is set, every endpoint except `GET /health` requires `Authorization: Bearer <API_TOKEN>`.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `3000` | HTTP port, from 1 to 65535. |
| `API_TOKEN` | unset | Optional bearer token for API and readiness requests. |
| `SCAN_WORKERS` | `2` | Concurrent scan workers, from 1 to 64. |
| `TRIVY_MODE` | `local` | `local` or `server`. |
| `TRIVY_SERVERS` | empty | Comma-separated HTTP(S) Trivy server URLs; required in server mode. |
| `TRIVY_TOKEN` | unset | Token passed to the Trivy client through its environment, never through command-line arguments. |
| `LOG_LEVEL` | `info` | Pino level: `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent`. |

Invalid configuration stops startup with a descriptive error. Logs are structured JSON on stdout and include `scanId` for scan work.

## Processing and architecture

- `app/src/domain/`: job and finding types, GitHub repository acceptance, and CRITICAL validation/filtering policy.
- `app/src/service/`: transport-independent submission, query, lifecycle, readiness, and report-processing use cases.
- `app/src/service/ports/`: tool-independent APIs for jobs, findings, audit, transactions, scanning, availability, cloning, workspaces, report reading, web lifecycle, logging, and ID generation.
- `app/src/worker/`: bounded generic worker pool and pipeline orchestration using service contracts.
- `app/src/controller/`: Fastify routes, HTTP validation/authentication, probes, response streaming, and the `WebServer` implementation.
- `app/src/infrastructure/`: Prisma/SQLite, Trivy, Git, Node filesystem/subprocess, `stream-json`, and Pino adapters.
- `app/src/config/`: validated environment configuration.
- `app/src/index.ts`: the composition root that selects and wires concrete implementations.

Domain and service code do not import transport or infrastructure implementations. Job metadata, findings, and audit have separate APIs; state changes and their audit events commit in one Prisma transaction through `ScanUnitOfWork`. Worker scheduling depends on `ScannerAvailability`, not the Trivy server pool.

Each job uses `os.tmpdir()/code-guardian/<scanId>/`. The pipeline checks free disk space before cloning, uses a shallow non-interactive Git clone, gives Trivy a 15-minute timeout, and removes the whole workspace in `finally` on success or failure. Clone and scanner commands use argument arrays with no shell.

The report reader consumes `Results[].Vulnerabilities[]` incrementally with `stream-json` and applies backpressure to object delivery. The application report service performs domain filtering for `Severity === "CRITICAL"` and writes batches of 500. It never calls `fs.readFile` or `JSON.parse` on report content.

Status polls read only job metadata. Finished responses retrieve findings in stable cursor pages of 500 and stream the existing full `criticalVulnerabilities` JSON array incrementally, without creating an all-findings array in the service or Fastify. A storage failure after streaming starts aborts the response; clients must reject truncated JSON rather than accepting partial findings.

The `jobs` table is the durable queue. Startup marks stale `Scanning` jobs `Failed` with `service restarted`; unfinished `Queued` jobs remain claimable. Every state transition is appended to `job_events`. SIGTERM and SIGINT stop new work, cleanly fail active subprocess work, preserve queued jobs, close HTTP, and disconnect the database. On Windows, operating-system process termination does not deliver Node signal handlers in the same way as Unix; use the service manager's graceful-stop integration when deploying there.

## Worker sizing

The default of two workers bounds concurrent Git/Trivy processes and parser batches. Stream parsing keeps the Node heap small, but total pod memory also includes Node, Prisma/SQLite, Git, and Trivy client processes. Keep Trivy servers outside the constrained application pod. Raise `SCAN_WORKERS` only after measuring RSS and external-process memory under representative load; a large value can exceed a 256 MB pod even when the parser remains streaming.

## Trivy server pool

Start two servers in separate terminals (each needs its own vulnerability database cache and memory budget):

```sh
export TRIVY_TOKEN='replace-with-a-shared-token'
trivy server --listen 127.0.0.1:4954 --token "$TRIVY_TOKEN"
```

```sh
export TRIVY_TOKEN='replace-with-a-shared-token'
trivy server --listen 127.0.0.1:4955 --token "$TRIVY_TOKEN"
```

Run Code Guardian against them from the application directory:

```sh
cd app
export TRIVY_TOKEN='replace-with-a-shared-token'
TRIVY_MODE=server \
TRIVY_SERVERS=http://127.0.0.1:4954,http://127.0.0.1:4955 \
npm start
```

The pool probes `/healthz` and `/version` every 30 seconds. A server is eligible only when both checks pass and `/version` reports a downloaded vulnerability database. `UpdatedAt` drift is logged as a warning. Dispatch chooses the healthy server with the fewest in-flight scans and breaks ties round-robin. If no server is healthy, jobs remain `Queued` and the wait is logged. Mid-scan failures are not retried automatically.

Trivy server traffic contains repository vulnerability data. Trivy does not provide TLS itself; use an authenticated TLS-terminating proxy for remote servers and configure the corresponding `https://` URLs.

## Automated tests

Run the complete routine suite, strict test type-checking, or per-file TypeScript source coverage from `app/` with:

```sh
cd app
npm test
npm run test:typecheck
npm run test:coverage
```

`npm test` includes test type-checking. The tests use Node.js built-in test and coverage support with the existing `tsx` and TypeScript tooling; no additional test dependency is required. The explicit `app/test/index.ts` entry point is cross-platform, and `app/tsconfig.test.json` checks `app/src/` and `app/test/` without emitting test files into `app/dist/`.

Unit and component tests use typed mocks or fakes only at external boundaries such as processes, clocks, network, persistence, and workspace ports. They also exercise the real streaming parser, Fastify injection, and disposable SQLite databases built with the committed migrations. Routine tests do not open network ports, invoke real Git or Trivy processes, or read or modify the configured application database. Temporary fixtures and workspaces are removed after each run.

The memory regression generates 10,001 mixed-severity findings across multiple results, including enough ignored payload to exceed the child's old-space allowance if loaded as a whole document. A constrained child uses the production reader and processing service with `--max-old-space-size=64`. The parent requires exactly 2,501 CRITICAL findings, batches of at most 500, sampled heap usage of at most 48 MiB, and maximum RSS of at most 192 MiB. It reports the measured values and fails on incorrect counts, missing metrics, OOM, non-zero exit, or budget excess. The mock store retains counters and measurements, never an expected-findings array.

This routine regression supplements rather than replaces the WSL whole-container acceptance checks. The 525 MiB fixture, real GitHub/Trivy scans, server pool, OOM negative control, low-disk behavior, and cgroup limits remain acceptance-only workloads; process-local memory budgets are not whole-container compliance evidence.

## 500 MiB memory self-test

Generate a deterministic Trivy-shaped report (525 MiB in this example), then run the built report-processing path from `app/` with a 150 MiB old-space limit:

```sh
cd app
npm run generate-fixture -- tmp/trivy-fixture.json 525
node --max-old-space-size=150 dist/index.js --self-test tmp/trivy-fixture.json
```

The generator streams its output to disk. The self-test uses the production `StreamJsonReportReader` and `ReportProcessingService`, creates a Finished job with the stored findings, and compares parsed and persisted totals using `FindingStore.count()` rather than loading findings. It logs finding counts and `process.memoryUsage()`.

The self-test applies the committed migrations to a new temporary SQLite database and claims only its fixture job by ID. It does not open, recover, or modify the normal application database. The temporary database is deleted after both successful and failed checks, so its job cannot be inspected through the server afterward. The commands above require no additional database environment setup. A passing small fixture is not a substitute for this check.

To inspect dependency advisories and scan this repository itself:

```sh
npm --prefix app audit
trivy fs .
```

## Operational limits and future work

This deliverable is a single-instance service. SQLite write locking and its claim semantics are not intended for multiple replicas; use PostgreSQL with database row locking before scaling horizontally. Public result pagination, React, GraphQL, and per-scan container sandboxing are future work. The root Compose runtime already enforces whole-container memory limits as documented above. Finished responses use internal cursor pages for bounded memory without changing the public API. For production hardening, run as an unprivileged user with a read-only root filesystem and consider gVisor or seccomp for scanner isolation.
