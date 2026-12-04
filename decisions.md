# Code Guardian — Design Decisions

This document records the agreed design for the Code Guardian service, including
assumptions and trade-offs made where the assignment brief
(`docs/Backend - Gadi .pdf`) is silent or ambiguous. Each entry notes what the
brief required versus what we decided.

## Scope

- **Ship:** the core REST backend (scan submission, status polling, streaming
  pipeline, cleanup, error handling).
- **Also ship:** the optional React frontend (Bonus A), the Docker Compose
  constrained-memory runtime, and its WSL acceptance harness (Bonus C).
- **Also ship:** GraphQL (Bonus B) alongside the required REST API; both transports use the same service layer.
- The brief leaves "store" undefined and never asks for durability; we
  deliberately exceed it with a real database (see Persistence) because the
  target is a production-shaped service, while keeping the graded core
  (memory, streams, error handling, types) simple and isolated.

## API contract

- `POST /api/scan` — accepts HTTPS URLs matching `REPOSITORY_URL_PATTERNS`, whose
  default `https://github.com/*/*` preserves the assignment's GitHub-only contract.
  Patterns use exact hosts and literal or single-segment `*` path components
  (WHATWG `URL` parsing; no credentials-in-URL, queries, fragments, or IP-literal
  hosts). Invalid input → 400. Valid input → **202** with
  `{ "scanId": "<uuidv4>", "status": "Queued" }`. Never blocks on cloning or scanning.
- `GET /api/scan/:scanId` — unknown ID → **404** `{ "error": "..." }`.
  Status is exactly one of `Queued`, `Scanning`, `Finished`, `Failed`.
  `Failed` jobs carry an `error` message field. By default, `Finished` jobs
  carry the full list of critical vulnerabilities using Trivy's own field
  names (`VulnerabilityID`, `PkgName`, `InstalledVersion`, `FixedVersion`,
  `Title`, `Severity`).
- **Extension beyond the brief:** the same status endpoint accepts optional
  `limit` and `cursor` query parameters. Supplying either selects a bounded
  finished-finding page with an optional `nextCursor`; omitting both preserves
  the complete streamed response and its existing shape. `limit` defaults to
  500 and accepts 1–500, while `cursor` is a positive safe integer. This
  additive extension lets the optional frontend avoid downloading and parsing
  an unbounded result without breaking the assignment's original API clients.
- Cloning is folded into `Scanning` — the brief defines no separate state.
- `GET /health`, `GET /ready` for 24/7 operation.
- **Auth:** optional bearer token via `API_TOKEN` env var; when set, all
  endpoints except `/health` require it. No user management or ACLs — the
  brief never asks for them and production authn/authz belongs at an API
  gateway (documented, not implemented).
- Default port 3000 (`PORT` env).

## Layering (REST and GraphQL)

> **Note:** the architecture style is requirement-driven — the brief explicitly
> asks for controller/service/worker separation. We use plain application-owned
> interfaces plus constructor injection, without a DI framework or DTO-mapping
> ceremony. The worker pipeline composes clone → scan → read → filter → store
> stages, while all external technologies sit behind ports and adapters.

- `app/src/domain/` owns job/finding types, configurable repository acceptance, and
  CRITICAL validation/filtering. It has no outward dependencies.
- `app/src/service/` owns submission, queries, lifecycle, readiness, and report
  processing. `app/src/service/ports/` defines tool-independent APIs for jobs,
  findings, audit, transactions, scanner execution/availability, cloning,
  workspaces, report reading, web lifecycle, logging, and ID generation.
- `app/src/worker/` contains only generic scheduling and pipeline orchestration; it
  depends on service use cases and ports, never Trivy or persistence adapters.
- `app/src/controller/` contains the Fastify web implementation and maps typed
  application errors to HTTP responses.
- `app/src/infrastructure/` contains Prisma/SQLite, Trivy, Git, Node
  filesystem/subprocess, `stream-json`, and Pino implementations.
- `app/src/index.ts` is the only composition root that selects concrete adapters.
- GraphQL resolvers and REST controllers call the same service layer; nothing
  below the transport changes.

## HIGH architecture issues resolved

These entries preserve the reviewed defects and the decisions that corrected
them; they are no longer accepted implementation behavior.

- **Unbounded result reads.** The former repository loaded every finding on
  every poll, and the self-test loaded all findings to count them. Now
  `JobStore` reads only metadata, `FindingStore` reads stable cursor pages
  capped at 500 rows and 1 MiB, Fastify streams the unchanged full-list JSON
  representation with backpressure, and the self-test uses
  `FindingStore.count()`. The optional public cursor extension reuses that
  internal boundary so browsers can avoid materializing the complete result;
  existing unparameterized clients retain the full streamed representation.
- **Incomplete layer APIs and infrastructure isolation.** Filesystem,
  streaming, scanner availability, audit, logging, and web lifecycle now have
  application-owned contracts. Repository and CRITICAL policies live in the
  domain, state changes and audit writes share a transactional unit of work,
  workers have no Trivy dependency, and concrete selection is centralized in
  `app/src/index.ts`.

## Persistence

- **SQLite via Prisma**, DB file at `app/data/code-guardian.db` relative to the repository root, migrations
  committed. `JobStore`, `FindingStore`, and `AuditTrail` are separate
  application-owned APIs with Prisma adapters. `ScanUnitOfWork` supplies
  transaction-bound job and audit stores so every state change and its event
  commit or roll back together. PostgreSQL can replace SQLite later (required
  for multi-replica scaling; SQLite cannot do `SKIP LOCKED`-style claiming).
- **`jobs` table is the queue.** `API_MAX_QUEUED_JOBS` caps durable queued
  work (default 100,000); the check and job/audit creation share one serialized
  transaction, and claiming a job frees capacity. Restart recovery: jobs left
  in `Scanning` at startup are marked `Failed` ("service restarted"); `Queued`
  jobs resume automatically. Metadata queries never join or map findings.
- **Persistence portability:** `PrismaFindingStore` delegates finding-page reads
  to `FindingPageQuery`, with `SqliteFindingPageQuery` owning the dialect-specific
  SQL. A future PostgreSQL implementation can replace that strategy without
  changing paging policy, but a real migration still requires provider, schema,
  configuration, and migration work; this is not a drop-in whole-database switch.
- **`vulnerabilities` table** — CRITICAL findings, streamed from the report
  reader and written in batches capped at 500 items and 1 MiB. Reads use stable
  ascending numeric-ID cursors, at most 500 rows and 1 MiB per page, plus a
  separate count operation.
- **`job_events` table** — persisted audit trail of every state transition.
- Single app instance only; multi-replica deployment is documented future
  work (needs DB job-claiming + PostgreSQL).
- **Container storage is directory-scoped and independently mounted.** Compose
  mounts `APP_DATA_SOURCE` (default `app-data`) at `/app/data` and
  `APP_WORKSPACE_SOURCE` (default `app-workspace`) at `/workspace`, with
  `TMPDIR=/workspace`. The stable `code-guardian` project and `app-data` key
  preserve the existing named-volume identity. Absolute host paths select bind
  mounts; the complete data directory keeps SQLite sidecars with the database,
  and UID 1000 must be able to write both directories.
- Named volumes survive ordinary `down`; `down --volumes` is an explicit data-
  destruction operation. Workspace capacity belongs to an externally
  provisioned filesystem/device/quota, not Compose. The verification `tmpfs`
  is failure injection only and is not physical limited-device evidence.

## Container images and provenance

- Node, unprivileged Nginx, and the optional Trivy server use reviewed,
  multi-architecture registry index digests. Refresh tags and digests together,
  verify amd64/arm64 support, and rerun builds and acceptance checks; never
  substitute a single-platform child digest for the shared Node index.
- The app has independent Trivy-download, build, production-dependency, and
  runtime stages. Prisma CLI is a production dependency because migrations run
  before every application start. The runtime keeps generated Prisma Client,
  migrations, and compiled service code, but excludes the app source tree,
  general build dependencies, the fixture generator, and memory scripts. Those
  verification assets remain in `verification/`, outside the production image.
- The frontend builds static assets with Node and serves them from
  unprivileged Nginx on container port 5173. Its template preserves `/api`
  proxying and adds SPA fallback; local Vite development remains unchanged.
- Trivy DB downloads intentionally remain fresh at image-build time. Existing
  memory evidence records client and server DB provenance where available;
  optional provenance failures are explicit and never change scan outcomes.
  Controlled DB artifacts and APT snapshots are deferred unless offline or
  byte-reproducible builds become requirements.

## Benchmark package boundary

- The operational benchmark is a self-contained top-level `bench/` npm package,
  separate from the production `app/` package. Its source, Prisma schema and
  migrations, generated client, CLI scripts, tests, local database, and lockfile
  stay under `bench/`; application builds and tests do not include them.
- Run benchmark setup and commands from `bench/`: `npm ci`,
  `npm run benchmark:deploy`, `npm run bench`, `npm run bench:report`,
  `npm run bench:compare`, and `npm run bench:resume`. Application commands
  remain in `app/`. Neither package imports test helpers or source across the
  package boundary.
- `docker-compose.yml` owns only the application and optional verification/
  Trivy-server services. `docker-compose.benchmark.yml` owns only the benchmark
  in the separate `code-guardian-benchmark` project. It joins the stable
  external application network, requires an existing `BENCHMARK_TARGET`, and
  has no `depends_on` or application lifecycle operations.
- The benchmark image contains no Git/Trivy; the production image contains no
  benchmark assets. Benchmark history lives only in `benchmark-data` at
  `/bench/data`. Benchmark cleanup never selects application containers or
  volumes. Old history migration is an explicit quiesced read-only copy, never
  an automatic move or deletion.
- The WSL wrapper requires an existing ready application and never issues
  application `up`, `down`, `kill`, or `restart`. A built-in-only compiled
  sampler crosses into `exec` through stdin and emits JSONL through host-owned
  stdout evidence; the benchmark reads that directory read-only. Post-stop
  draining precedes read-only reports and database evidence export.
- Wrapper measurements are `attached-container` and non-independent because
  the target predates the run. Cleanup checks application identity and database
  fingerprints. The target-failure control uses an unreachable loopback target,
  never an application kill, and missing accounting remains inconclusive.

## Worker pool

- In-process pool, size from `SCAN_WORKERS` env, **default 2** for unconstrained
  local development and **fixed at 1** in the constrained Compose runtime.
- Total-memory acceptance includes the application, Git, Trivy, database, and
  helpers. A V8 heap flag alone is not pod-memory evidence; raising the worker
  count requires a new measured concurrent workload.
- HTTP admission accepts at most 1,024 sockets and uses a 10,000-entry listen
  backlog. `API_CONCURRENCY` bounds metadata/finding reads (default 16), while
  `ScanSubmissionBatcher` serializes durable submissions in transactions of at
  most 100 jobs and matching audit events. `API_MAX_QUEUED_JOBS` bounds durable
  queued work in the same transactions. The constrained runtime uses a 64
  MiB V8 old-space cap and an exact 200,000,000-byte cgroup/no-swap limit.
  The external-client acceptance burst retries connection-limit resets and
  verifies 10,000 correct GETs, 10,000 unique POSTs, and exact persisted counts.

## Scanner

- One `Scanner` interface, two execution modes (`TRIVY_MODE`):
  - **`local` (default):** spawn `trivy fs --parallel 1 --scanners vuln
    --list-all-pkgs=false --format json --output <file> <dir>` from PATH via
    `child_process.spawn` with an argument array (no shell, so no URL injection).
    The options bound analysis concurrency and omit secret/all-package output
    that the application never consumes; CRITICAL filtering remains in domain
    policy.
  - **`server`:** `TRIVY_SERVERS` is a configurable comma-separated list of N
    server URLs (`http://` or `https://`); the worker runs
    `trivy fs --server <url>` as a client. The clone and the JSON report stay
    local to the worker; only vulnerability matching happens server-side
    (verified against Trivy client/server docs).
- **Constrained image databases:** the Dockerfile preloads Trivy's vulnerability
  and Java databases as the runtime user. Compose skips runtime DB updates to
  avoid the measured download/cache peak; rebuild the image to refresh them.
  Non-container local development continues to use Trivy's normal updates.
- **Severity filtering is application policy.** The `stream-json` adapter only
  navigates and streams vulnerability values; the domain validates and selects
  exact `CRITICAL` findings, and `ReportProcessingService` batches and stores
  them. Trivy's `--severity` flag is not used.
- **Server pool health:** a background prober checks every configured server
  every 30 s — `/healthz` (liveness) and `/version` (readiness: vulnerability
  DB downloaded, since `/healthz` alone can pass on a cold server). Only
  doubly-passing servers are eligible. DB `UpdatedAt` drift across the pool
  is logged as a warning.
- **Dispatch:** client-side least-in-flight among healthy servers, tie-break
  round-robin. No external load balancer — only this service talks to Trivy,
  so per-job server selection is the correct pattern. Empty/unhealthy pool →
  job stays `Queued` until a server recovers (wait is logged).
- **No automatic retry on mid-scan Trivy failure.** A failed scan RPC fails
  the job (`Failed` + error recorded); the caller may resubmit.
  *Assumption recorded here per decision discussion:* retrying was rejected
  to keep failure semantics simple and observable.
- Optional `TRIVY_TOKEN` (env only, never committed). Trivy itself has no TLS;
  `https://` server URLs assume a TLS-terminating proxy (documented).
- **Trivy version pinned to 0.77.x** in docs/install instructions, never
  `latest` — supply-chain incident note: malicious v0.69.4 release (March
  2026, GHSA-69fq-xp46-6x23).
- Trivy servers are external infrastructure: documented run commands in
  README (including a two-server example), not shipped. Servers need their
  own memory budget (can be GBs) — never co-located with this service's
  constrained pod.
- **Trivy process memory remains a high operational risk.** Streaming only
  bounds report parsing; local Trivy, Git, Node, Prisma/SQLite, and page cache
  share the pod cgroup. Post-change real API scans of local NodeGoat, local VS
  Code, and server-mode NodeGoat reached `Finished` but exceeded the strict
  199,999,488-byte effective peak limit by 24,576, 937,984, and 110,592 bytes
  respectively. Maximum observed Trivy `VmHWM` was 77,045,760, 71,585,792, and
  116,551,680 bytes. Those were failures under the previous 200,000,000-byte
  setting. A historical 256,000,000-byte acceptance run passed two local and two
  server-mode NodeGoat scans with respective peaks of 127,037,440 and
  127,516,672 bytes. Those observed peaks are below 200,000,000 bytes, but the
  256 MB run is not a 200 MB acceptance result. The README retains the full
  evidence and does not claim arbitrary large-repository compliance or server
  mode as a memory-
  compliance workaround. Use representative measurements, appropriately sized
  isolated scan workers, and a larger pod budget where required.

## Pipeline, memory, cleanup

- `StreamJsonReportReader` composes `stream-json`'s parser, `pick` with the
  exact `Results.<index>.Vulnerabilities.<index>` path filter, and
  `streamValues`. It yields one vulnerability at a time with pipeline
  backpressure and destroys the pipeline on errors or early consumer exit.
  Raw strings, keys, and numbers are capped before the parser can accumulate
  them, in addition to the per-vulnerability raw-byte cap.
  Never `fs.readFile`/`JSON.parse` on results (pass/fail).
- `ReportProcessingService` applies domain CRITICAL filtering and writes
  batches bounded to 500 items and 1 MiB of retained finding data. Malformed
  CRITICAL records are skipped and counted as `skippedMalformedCritical` in
  the completion log; malformed JSON and reader/storage failures remain fatal
  to the scan. Status polls load metadata only. Finished responses use stable
  cursor pages capped at 500 rows and 1 MiB of retained finding data, with a
  continuation cursor whenever either page budget is reached. Unparameterized
  responses use incremental Fastify JSON output; opt-in paginated responses
  return one bounded page and its next cursor. If a storage read fails after
  full-response streaming begins, the response is aborted rather than
  presented as complete.
- Each scan gets a workspace `os.tmpdir()/code-guardian/<scanId>/`; clone and
  JSON report live there and are deleted in a `finally` block on **every**
  outcome — success, Trivy failure, clone failure, disk-full, parse error.
  Before job recovery, single-instance startup sweeps every orphaned entry
  under the application-owned root, logs the count, and fails startup on sweep
  errors.
- Clone: `git clone --depth 1 --single-branch`, `GIT_TERMINAL_PROMPT=0`,
  credential helpers disabled. `CLONE_TIMEOUT_MS` defaults to 300,000 ms;
  `CLONE_MAX_BYTES` defaults to 1 GiB. A streaming directory walk samples the
  clone including `.git` every second and checks it again after Git exits.
  Exceeding the cap aborts with `CLONE_SIZE_EXCEEDED`. This is an observed
  logical-byte cap, not an instantaneous allocated-block quota: polling can
  overshoot, so a hard disk ceiling still requires an external filesystem
  quota/device.
- Trivy execution timeout: 15 minutes. Disk-space pre-flight check before
  cloning.

## Security posture

- Fastify JSON-schema validation on all inputs; `@fastify/helmet` defaults.
- No shell execution anywhere; all subprocess calls use argument arrays.
- Env-based config validated at boot (fail fast on bad config).
- Sandboxing stance: `trivy fs` never executes repo code (it parses files),
  so process-level mitigations above suffice for the deliverable. Per-scan
  container sandboxing (gVisor/seccomp, unprivileged user, read-only rootfs)
  is documented as production hardening, not implemented.
- Committed lockfile; README shows running Trivy / `npm audit` against this
  repo itself. No secrets in the repo.

## Observability & robustness (24/7)

- `pino` structured JSON logs to stdout (level via env); every request, job
  state transition, and external action (clone/trivy/parse/cleanup
  start+end) logged with `scanId` correlation.
- Graceful shutdown: stop accepting work, leave `Queued` jobs in the DB,
  finish or cleanly fail in-flight scans.
- Unexpected errors fail the affected job and are logged — they must not
  crash the process.

## Verification

- `verification/scripts/generate-fixture.ts` fabricates a 500 MB+ Trivy-shaped JSON (a
  real NodeGoat scan is far too small to exercise the OOM requirement — the
  brief assumes 500 MB but provides no such asset).
- README documents running `npm run generate-fixture -- tmp/trivy-fixture.json 525`
  from `verification/`, followed by `npm run self-test -- tmp/trivy-fixture.json`.
  The self-test entry preserves the assignment's 150 MiB old-space limit and the
  constrained runtime's 1 MiB semi-space setting.
  The self-test uses production report processing and compares parsed and
  persisted counts without reading the finding collection.
- **Persistent routine verification:** `npm test` performs strict test
  type-checking and runs the explicit cross-platform `verification/test/index.ts` entry;
  `npm run test:coverage` adds Node's per-file TypeScript source coverage.
  Tests use `node:test`, `tsx`, and typed mocks/fakes at external process,
  clock, network, persistence, and workspace boundaries, while retaining real
  domain/service/policy orchestration, streaming-parser I/O, Fastify injection,
  and migration-built disposable SQLite components. No routine test uses the
  development database, real Git/Trivy, or a listening network port.
- **HTTP burst acceptance:** `verify-wsl.sh http-load` (also included in `all`)
  runs the app at the exact 200,000,000-byte limit and drives simultaneous 10K
  GET and POST bursts from a separate unconstrained container. It checks all
  responses, unique IDs, exact job/audit counts, health, OOM state, and cgroup
  headroom without including the load generator in the app's memory accounting.
- **Routine memory regression:** a streamed 10,001-finding report with ignored
  payload fields and large retained CRITICAL fields runs through the production
  reader and processor in a child with a 64 MiB old-space cap. The parent
  requires exactly 2,501 CRITICAL findings, maximum 500-item/1 MiB writes, at
  most 48 MiB sampled heap and 192 MiB maximum RSS, and reports measured values.
  Its store keeps only counters and metrics, not expected findings. Missing
  metrics, incorrect counts, OOM, non-zero exits, and excess resource use fail
  the suite. This fast regression
  does not replace the 525 MiB self-test or the WSL whole-container cgroup,
  real-scan, failure, and negative-control acceptance workloads.

## Micro-defaults

Node 20 LTS · TypeScript 5.x `strict` · ESM modules · npm with committed
lockfile.
