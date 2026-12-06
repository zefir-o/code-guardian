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
- `app/src/infrastructure/` contains Node `node:sqlite`/SQLite, Trivy, Git, Node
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
- **GraphQL alias response amplification.** In addition to depth, root-field,
  finding-count, and 4,096 expanded-field limits, a conservative pre-execution
  estimate caps each serialized response at 16 MiB. A separate weighted 16 MiB
  aggregate reservation covers execution through serialization and raw response
  `finish`/`close`, with four abort-aware waiters, a five-second wait deadline,
  and a 30-second active-response timeout that destroys the socket before
  event-driven release. Costing prices alias multiplicity, fragment/variable
  expansion, the 1 MiB retained-finding-page contract, worst-case JSON escaping,
  fixed scalar values, response keys, and syntax before resolvers execute.
- **Clone size-walk cancellation and memory.** One clone-wide deadline covers
  Git and the final directory walk. There is no recursive polling during Git;
  one fresh walk runs after Git and before Trivy, avoiding repeated Node/Git
  filesystem overlap. Traversal has configurable 1,000,000-entry and fixed
  1,024 queued-directory bounds, stops waiting/iterating on abort, handles late
  filesystem outcomes without continuing work, and observes late growth. Node
  cannot cancel an already-issued OS `opendir`/`lstat`; late resource cleanup is
  necessarily best-effort. Oversized data may be fully written before final
  rejection, so early disk exhaustion protection requires an external quota.
- **Shutdown admission and cancellation.** Shutdown closes submission
  admission and new queue claims first, starts worker/HTTP drains together,
  drains admitted submission writes before database disconnect, aborts report
  and response iteration, preserves queued jobs, and enforces a configurable
  final deadline before forced connection close/process exit.

## Persistence

- **SQLite through Node 24 `node:sqlite`**, DB file at
  `app/data/code-guardian.db` relative to the repository root. Prisma CLI 7.10.1
  remains only for deploying the committed migrations; Prisma Client, the Better
  SQLite 3 adapter, generated runtime client, and debug-history workaround are
  removed. `JobStore`, `FindingStore`, and `AuditTrail` remain application-owned
  ports. `SqliteUnitOfWork` supplies transaction-bound job/audit stores so each
  state change and event commit or roll back together. A serialized root-operation
  queue prevents root writes from joining unrelated open transactions and skips
  aborted finding writes after lock waits. Synchronous SQLite calls are contained
  in the infrastructure adapter. PostgreSQL remains real future provider/schema/
  migration/dialect/concurrency work for multi-replica scaling, not a config switch.
- **`jobs` table is the queue.** `API_MAX_QUEUED_JOBS` caps durable queued
  work (default 100,000); the check and job/audit creation share one serialized
  transaction, and claiming a job frees capacity. Restart recovery: jobs left
  in `Scanning` at startup are marked `Failed` ("service restarted"); `Queued`
  jobs resume automatically. Metadata queries never join or map findings.
- **Persistence portability:** `SqliteFindingStore` delegates finding-page reads
  to `FindingPageQuery`, with `SqliteFindingPageQuery` owning the dialect-specific
  SQL. The service ports and this strategy—not a vendor library—are the replacement
  boundary. Integer unixepoch-ms timestamps remain compatible with existing
  Prisma-created rows, and `updatedAt` is maintained explicitly.
- **Why the Prisma runtime was replaced:** Prisma originally provided typed models,
  migrations, transactions, and test tooling, but the ports—not Prisma—provided
  replaceability. Removing its client/native adapter also removes ADR-006's
  version-fragile debug-history workaround. Node support and types deliberately
  move from 20.19 to Node 24. `node:sqlite` remains experimental and upgrades must
  rerun all persistence and memory checks. The final routine child measured
  17.27 MiB sampled heap/93.44 MB max RSS versus roughly 28 MiB/130–140 MB before;
  this is process-local evidence, not whole-pipeline acceptance. WSL clone/Trivy
  acceptance remains required before claiming the 200 MB improvement.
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
  before every application start. The runtime keeps migrations and compiled
  service code, with no Prisma Client or generated runtime client, and excludes
  the app source tree,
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
  queued work in the same transactions. The constrained runtime uses a 48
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
- **Constrained Go runtime:** Compose gives local Trivy `GOMEMLIMIT=64MiB`,
  `GOGC=25`, `GOMAXPROCS=2`, and `GODEBUG=madvdontneed=1` by default, with
  environment overrides for measurement. These settings trade CPU for lower
  retained heap, prompt return of freed heap pages, and bounded runtime
  parallelism without changing vulnerability results. The Go limit is soft and
  does not replace the whole-container cgroup bound.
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
- **Local Trivy memory is outside application control.** Trivy is a separate Go
  process with its own allocator, vulnerability-database mappings, analysis
  caches, and file accesses. Streaming its JSON output cannot bound those
  internals. `--parallel 1`, vulnerability-only output, disabled package listing,
  `GOMEMLIMIT`, `GOGC`, `GOMAXPROCS`, and `GODEBUG` reduce exposure but are not a
  hard per-process memory guarantee. The cgroup can enforce a hard ceiling only
  by reclaiming or terminating work; it cannot make Trivy complete an arbitrarily
  large scan. The final VS Code attempt sampled Trivy `VmHWM` at 135,823,360
  bytes before the combined container peak failed. Server mode moves matching
  off-box but leaves the local client, Git, report, and page cache in the pod.
- **Filesystem scan-cache experiment was not adopted.** Trivy documents `memory`
  as the filesystem-scan default and offers `fs`/Redis backends. Changing only
  `--cache-backend fs` while retaining the preloaded DB avoided an early OOM but
  exceeded the 15-minute scanner deadline and produced no successful scan; its
  latency and cache retention are unacceptable as an unbounded default. Moving
  `--cache-dir` also hid the preloaded DB and correctly failed first-run checks.
  Path skipping was not adopted because skipping source can change vulnerability
  results, and no evidence showed `.git` was the memory driver.
- **Trivy process memory remains a high operational risk.** Streaming only
  bounds report parsing; local Trivy, Git, Node, node:sqlite/SQLite, and page cache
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
  On 2026-12-05, the 48 MiB Node/64 MiB soft Go runtime policy allowed VS Code
  to finish with five CRITICAL findings and no OOM, but its 200,413,184-byte
  cgroup peak still failed the effective limit by 413,696 bytes. With production
  low-memory Git settings, the real Linux clone was OOM-killed before completion
  at 699,278,327 observed bytes; its 201,519,104-byte peak failed by 1,519,616
  bytes. Maximum sampled Git RSS fell from 134,447,104 to 74,727,424 bytes, but
  that improvement is not acceptance evidence. No completed ≥1 GiB scan or
  compliant VS Code run is claimed. A verification-only split-checkout run let
  the no-checkout clone finish, but the separate checkout was OOM-killed with
  exit 137 at 691,581,810 observed bytes; its 202,080,256-byte peak failed by
  2,080,768 bytes. Split checkout isolated the failing phase but was not promoted
  to production. Adding `checkout.workers=1` to that experiment OOM-killed the
  Node API before completion facts were produced; the 203,083,776-byte peak
  failed by 3,084,288 bytes and left 861,293,885 residual apparent bytes before
  harness cleanup. This setting was not promoted either. Separately, the
  pre-restrictive-Git 2026-12-05 standard
  `all` suite exited zero: HTTP load, the 525 MiB fixture, local/server NodeGoat
  scans, negative controls, scanner failure, clone-cap enforcement, and disk-full
  behavior all passed at the exact 200,000,000-byte setting. Those workloads do
  not include or supersede the failed large-repository attempts. The initial
  restrictive-Git candidate OOM-killed during Linux clone. Removing active
  polling while retaining final enforcement then completed a 2,019,042,055-byte
  shallow clone, but Trivy subsequently OOM-killed at a 201,859,072-byte peak.
  A Go32/GOGC10/GOMAXPROCS1 override also OOM-killed and was not adopted. Two real
  NodeGoat scans retained correct results with final-only walking but reached
  the limit with zero headroom. Local Trivy/Node/page-cache overlap remains
  unresolved; the clone phase no longer fails in this run. With `node:sqlite`
  and Trivy's filesystem cache, the full Linux pipeline later reached `Finished`
  with no OOM, but its best 200,597,504-byte peak still failed the effective
  limit by 598,016 bytes. Default Trivy memory cache OOM-killed; Node 40/44,
  Go16/32, `.git` skipping, two-stage SBOM, and parent `memory.high` variants did
  not produce a strict pass. A `vmtouch` eviction run became unhealthy through
  I/O/CPU thrashing and was stopped. No strict 200 MB Linux configuration is
  accepted.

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
- Clone: `git clone --depth 1 --single-branch --no-tags`,
  `GIT_TERMINAL_PROMPT=0`, credential helpers disabled. Production Git uses one
  pack thread, 1 MiB pack-window/delta/delta-base caches, an 8 MiB packed-Git
  limit, 4 KiB pack windows, a 1 MiB big-file threshold, and sequential checkout.
  Pack-creation knobs are included only to match the measured restrictive profile;
  they are not represented as received-pack guarantees. `CLONE_TIMEOUT_MS`
  defaults to 300,000 ms and covers Git plus every size walk;
  `CLONE_MAX_BYTES` defaults to 1 GiB and `CLONE_MAX_ENTRIES` to 1,000,000
  directory entries. Both are operator-configurable, but safe production values
  for particular repository classes remain unknown until measured. One fresh
  directory walk runs after Git and before Trivy, with no recursive polling
  during Git. Walks stop at the byte/entry caps and have a 1,024 queued-directory
  bound. Exceeding the byte cap fails with `CLONE_SIZE_EXCEEDED`; traversal
  budget excess is `CLONE_FAILED`. This final logical-byte/entry check does not
  prevent temporary disk exhaustion: oversized data may be fully written before
  rejection, so a hard ceiling requires an external filesystem quota/device.
- Trivy execution timeout defaults to 15 minutes and is configurable through
  `TRIVY_TIMEOUT_MS` up to 24 hours for local and server adapters. Long-running
  acceptance experiments may use 10 hours (36,000,000 ms); extending time never
  relaxes correctness, cleanup, OOM, or the 200,000,000-byte memory verdict.
  Disk-space pre-flight check before cloning.
- **POSIX process-tree cleanup uses the detached-child guarantee.** Children are
  spawned detached, so the child PID is the new process-group ID and `-pid`
  signals that group. The previous nonexistent `process.getpgid` lookup was
  removed; it forced direct-child-only fallback and could leave wrapper children
  alive. Fake-clock unit tests and a real Linux shell-plus-child smoke test verify
  SIGTERM/SIGKILL timeout cleanup without live residual processes.
- **Bounded streaming clone is a research direction, not implemented behavior.**
  Standard Git remains the production `RepositoryCloner`. Before writing a custom
  cloner, measure shallow support and whole-pipeline memory in maintained
  embeddable Git implementations. A genuine replacement must implement smart
  HTTP negotiation, shallow refs, streaming pack parsing, bounded disk-backed
  delta/index handling, object/pack integrity verification, secure tree
  checkout, path/symlink protection, cancellation, quotas, and cleanup. A source
  archive or incomplete checkout is not a clone. A 5–10 MB runtime footprint is
  an aspirational measurement target for a small native implementation, not a
  claim about Node or an existing library; arbitrary delta chains and huge
  objects require disk-backed processing rather than fixed-memory promises. An
  isolated libgit2 1.9.0 depth-1/single-branch C helper was OOM-killed while
  cloning Linux at 100,000,000 bytes/no swap on 2026-12-05: peak 114,184,192
  bytes versus a 99,999,744-byte effective limit, with 681,435,355 incomplete
  apparent bytes. A tuned profile disabling caches and bounding mmap/pack
  limits still OOM-killed at 100 MB (115,658,752-byte peak). At 200,000,000
  bytes it completed the shallow clone and full checkout without OOM at revision
  `b95a6d4916b4ac6812a0d7b848b04d3bff185d83`, with 1,992,123,388 apparent bytes
  and 97,307 files. Its 202,362,880-byte peak nevertheless exceeded the effective
  limit by 2,363,392 bytes. This is not resource acceptance and does not include
  Node or Trivy; no adoption has occurred.
- **Restrictive standard Git was also measured in isolation.** Git 2.47.3
  completed shallow/full-checkout Linux clones without OOM at 100 MB and 200 MB
  using 1 MiB pack/delta caches, 4 KiB mmap windows, an 8 MiB mapped-pack limit,
  and 1 MiB big-file threshold. The 100 MB run peaked at 107,307,008 bytes versus
  99,999,744 effective; the 200 MB run peaked at 213,307,392 versus 199,999,488.
  An ultra 1-byte/1 MiB variant was slower and worse (108,417,024 bytes at the
  100 MB setting). Every run resolved revision
  `b95a6d4916b4ac6812a0d7b848b04d3bff185d83` and produced about 1.99 GB/97,320
  files, but every strict resource verdict failed. These isolated results contain
  no Node/Trivy and were not promoted. Git docs also show that `pack.windowMemory`
  and `pack.deltaCacheSize` govern pack creation, while `checkout.workers=1` is
  already the default. See `verification/experiments/git-clone/README.md`.
- **Gitoxide did not pass either.** A pinned gix 0.62.0 helper using depth 1,
  `refs/heads/master`, and no tags was OOM-killed at 100,000,000 bytes/no swap
  after indexing 103.8k objects/1.4 GB decompressed. Its 101,380,096-byte peak
  exceeded the 99,999,744-byte effective limit by 1,380,352 bytes; checkout did
  not complete and no revision resolved. The residual workspace was 301,636,820
  apparent bytes/18 files. See `verification/experiments/gitoxide-clone/README.md`.
  No implementation replacement is justified by these isolated failures.
  Gitoxide's current controls include `--threads 1`, `pack.threads=1`,
  `checkout.workers=1`, `GIX_PACK_CACHE_MEMORY`, `GIX_OBJECT_CACHE_MEMORY`,
  `core.bigFileThreshold`, and `GIT_ALLOC_LIMIT`; its defaults use all cores and
  a 96 MB pack delta-base cache. A tuned one-worker/1 MB-cache run reached
  checkout with 680,426,532 residual bytes but still OOM-killed at a
  102,256,640-byte peak. The C-Git packed-Git mmap settings are not applicable.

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
- Graceful shutdown: stop accepting work and new claims, leave `Queued` jobs in
  the DB, abort/drain in-flight scans and responses, then disconnect SQLite.
  `SHUTDOWN_TIMEOUT_MS` defaults to 30,000 ms and bounds the entire cleanup;
  the Compose `stop_grace_period` is 40 seconds so Docker does not kill the
  process before its forced-exit deadline. Custom deployments must provide a
  grace period exceeding the configured timeout plus a scheduling margin.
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

Node 24 LTS · TypeScript 5.x `strict` · ESM modules · npm with committed
lockfile.
