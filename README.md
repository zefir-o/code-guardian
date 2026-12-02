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

```sh
npm ci
npm run prisma:deploy
npm run build
trivy --version
npm start
```

The server listens on `0.0.0.0:3000` by default. Prisma applies the committed migration to `./data/code-guardian.db`; the `data/` directory is local runtime state and is not committed.

For development with automatic reloads:

```sh
npm run dev
```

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

The status is exactly one of `Queued`, `Scanning`, `Finished`, or `Failed`. Failed results include `error`. Finished results include `criticalVulnerabilities`; every finding has `VulnerabilityID`, `PkgName`, `InstalledVersion`, `FixedVersion`, `Title`, and `Severity`.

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

- `src/controller/`: Fastify routes, validation, authentication, and probes.
- `src/service/`: transport-agnostic submission and result queries.
- `src/worker/`: bounded worker pool and clone → scan → parse → store pipeline.
- `src/scanner/`: scanner abstraction, local execution, and Trivy server pool.
- `src/persistence/`: repository interface and Prisma implementation.
- `src/domain/`: job status and vulnerability types.
- `src/config/`: validated environment configuration and logging.

Each job uses `os.tmpdir()/code-guardian/<scanId>/`. The pipeline checks free disk space before cloning, uses a shallow non-interactive Git clone, gives Trivy a 15-minute timeout, and removes the whole workspace in `finally` on success or failure. Clone and scanner commands use argument arrays with no shell.

The parser consumes `Results[].Vulnerabilities[]` incrementally. It creates a `stream-json` `streamArray` for each nested vulnerability array, retains one vulnerability object at a time, filters `Severity === "CRITICAL"`, and writes batches of 500. It never calls `fs.readFile` or `JSON.parse` on report content.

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

Run Code Guardian against them:

```sh
export TRIVY_TOKEN='replace-with-a-shared-token'
TRIVY_MODE=server \
TRIVY_SERVERS=http://127.0.0.1:4954,http://127.0.0.1:4955 \
npm start
```

The pool probes `/healthz` and `/version` every 30 seconds. A server is eligible only when both checks pass and `/version` reports a downloaded vulnerability database. `UpdatedAt` drift is logged as a warning. Dispatch chooses the healthy server with the fewest in-flight scans and breaks ties round-robin. If no server is healthy, jobs remain `Queued` and the wait is logged. Mid-scan failures are not retried automatically.

Trivy server traffic contains repository vulnerability data. Trivy does not provide TLS itself; use an authenticated TLS-terminating proxy for remote servers and configure the corresponding `https://` URLs.

## 500 MiB memory self-test

Generate a deterministic Trivy-shaped report (525 MiB in this example), then run the built parser with a 150 MiB old-space limit:

```sh
npm run generate-fixture -- tmp/trivy-fixture.json 525
node --max-old-space-size=150 dist/index.js --self-test tmp/trivy-fixture.json
```

The generator streams its output to disk. The self-test uses the production `parseReport` stage, creates a Finished job with the stored findings, and logs finding counts and `process.memoryUsage()`. It uses the normal local database, so run it in a development environment. Confirm the logged severity count and inspect the job through `GET /api/scan/:scanId` if desired. A passing small fixture is not a substitute for this check.

To inspect dependency advisories and scan this repository itself:

```sh
npm audit
trivy fs .
```

## Operational limits and future work

This deliverable is a single-instance service. SQLite write locking and its claim semantics are not intended for multiple replicas; use PostgreSQL with database row locking before scaling horizontally. Result pagination, React, GraphQL, Docker Compose memory limits, and per-scan container sandboxing are future work. For production hardening, run as an unprivileged user with a read-only root filesystem and consider gVisor or seccomp for scanner isolation.
