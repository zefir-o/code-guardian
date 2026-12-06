# Technical Architecture Reference

Detailed information for reviewers and AI tools. Start with the [human-readable overview](solution-architecture.md).

Code Guardian is a single-instance, asynchronous scanning service. Fastify exposes REST and GraphQL, an in-process worker pool clones repositories and runs Trivy, and Node 24 `node:sqlite`/SQLite persists jobs, findings, and state-transition events. Report ingestion and result retrieval are streamed and bounded; the current retention policy is strictly **CRITICAL-only**.

See also the visual [C4 Architecture](c4-architecture.md). This document describes the current checkout. **Implemented / Accepted** entries describe existing behavior; **Proposed / Future** entries are recommendations, not available features. For setup commands, see [Getting Started](getting-started.md).

## Scope and engineering posture

Although the assignment describes a small application, its streaming and memory constraints require deliberate engineering. The solution therefore invests in clean boundaries, durable state, bounded processing, and verification while staying within a home-assignment timebox. It avoids a dependency-injection framework, external broker, generic plugin system, full dashboard, and production identity platform. Extra engineering is justified where it protects the core requirements or demonstrates replaceability; larger production capabilities remain explicit future work rather than hidden complexity.

**Throughput is explicitly out of scope.** A 256 MB-class memory budget favors bounded, mostly sequential scanning over high concurrency. The design prioritizes correctness and memory safety over scans per second; higher throughput requires a larger resource budget and separately measured scaling decisions.

## Design decisions

### ADR-001: Keep business policy inside a clean dependency boundary — Implemented / Accepted

**Context:** The primary design goal is a visible controller/service/worker separation with testable policy and replaceable external tools.

**Decision:** Domain and service code own policy and use cases. Application-owned interfaces live in `app/src/service/ports/`; controllers and workers depend on services, while infrastructure implements the ports. `app/src/index.ts` is the only composition root that selects and wires concrete adapters.

**Rationale and consequences:** This keeps HTTP, Prisma, Git, Trivy, filesystem, and parser details out of core policy at the cost of more interfaces and wiring. Adapter replacement can leave services and workers unchanged **only when the existing contracts and data shape are preserved**. In particular, a different scanner needs a report/domain adapter if it does not produce the expected Trivy JSON shape. PostgreSQL is not a drop-in SQLite replacement: the Prisma provider/schema/migrations, the raw SQLite pagination query, and transaction/claim semantics require provider-specific work.

### ADR-002: Use a durable queue with bounded in-process workers — Implemented / Accepted

**Context:** Clone and scan latency must not block submission, but unbounded background work would defeat the memory goal.

**Decision:** `POST /api/scan` persists a `Queued` job and returns HTTP 202. `app/src/worker/worker-pool.ts` claims jobs through `ScanLifecycle`; `SCAN_WORKERS` limits active pipelines (default 2, Compose 1). `jobs` is the durable queue, and each state change is committed with its `job_events` audit record by `SqliteUnitOfWork`.

**Tradeoffs:** This is simple and survives process restarts without another broker. It is not a distributed worker system. Startup recovery assumes one active instance; horizontal scaling needs a different claiming and deployment design.

### ADR-003: Retain only validated CRITICAL findings — Implemented / Accepted

**Context:** The original contract asks for critical vulnerabilities and a bounded result set.

**Decision:** `app/src/domain/critical-vulnerability.ts` accepts only records with `Severity === "CRITICAL"` and validates the exposed fields. `ReportProcessingService` discards other severities and skips malformed CRITICAL records. The domain type and SQLite-row-to-domain conversion also force `Severity: "CRITICAL"` (`app/src/domain/scan.ts`, `app/src/infrastructure/persistence/sqlite-finding-store.ts`).

**Consequences:** Stored volume is reduced and the API can expose `criticalVulnerabilities`. This is deliberate assignment compliance, **not a recommended general-purpose scanner design**: the filter is hard-coded and not configurable. There is currently **no all-severity retention and no `severity` query parameter**. Retaining all validated findings and filtering at query time would be more flexible. See ADR-F01.

### ADR-004: Bound ingestion by both object count and retained bytes — Implemented / Accepted

**Context:** A count-only batch limit is insufficient when individual findings contain large strings; loading the whole report is prohibited.

**Decision:** `app/src/infrastructure/report/stream-json-report-reader.ts` composes a file stream, raw-byte limiter, `stream-json` parser/filter, and `streamValues`. It yields individual `Results.<n>.Vulnerabilities.<n>` values. `app/src/service/report-processing.ts` writes batches bounded by **500 findings and 1 MiB of retained-finding accounting**. Finding pages use the same count and byte budgets through `app/src/infrastructure/persistence/sqlite-finding-page-query.ts`.

**Rationale and consequences:** Streaming provides backpressure and avoids an all-report/all-findings array. The byte limiter independently caps each raw JSON string, key, and number and each complete raw vulnerability at `REPORT_MAX_VULNERABILITY_BYTES` (default 1 MiB). These are scalar/per-vulnerability caps, not a whole-report size cap. The report still exists on disk during processing, and these limits do not bound Git, Trivy, SQLite, or page-cache memory.

### ADR-005: Stream full REST results; page bounded API results — Implemented / Accepted

**Context:** Compatibility requires the original complete finished response, while clients also need bounded downloads.

**Decision:** REST `GET /api/scan/:scanId` without query parameters reads stable internal cursor pages and incrementally writes the JSON array (`app/src/controller/scan-controller.ts`). Supplying `limit` and/or `cursor` returns one bounded page; `limit` is 1–500. GraphQL finished-finding selections always use a bounded page and apply operation-cost budgets. Metadata-only polls do not read findings.

**Tradeoffs:** The unparameterized REST response remains compatible without retaining the complete array in the service, but its **response size is not capped**. Explicit REST pages and GraphQL responses are bounded. A storage failure during a full REST stream can truncate the response, so clients must reject invalid/incomplete JSON.

### ADR-006: Prisma 7 debug-history workaround — Superseded / Removed

**Context:** Prisma 7 internal debug ring buffers retained bulk-insert arguments and broke bounded-memory behavior even with debug output disabled. The previous adapter cleared and overwrote that private history after every `createMany` chunk, depending on Prisma internals.

**Current decision:** The production runtime no longer imports Prisma Client or Better SQLite 3. `node:sqlite` finding insertion uses bounded, atomic multi-row SQL statements, so `release-prisma-debug-history.ts` and its private-debug dependency are removed rather than carried forward. Prisma CLI 7.10.1 remains only for deploying committed migrations.

**Consequences:** The fragile workaround is no longer executed or supported. This ADR records why the old adapter changed; routine memory, migration-built component, 525 MiB self-test, and WSL whole-container checks remain mandatory when persistence changes.

### ADR-007: Offer local and server Trivy adapters without hiding their runtime boundary — Implemented / Accepted

**Context:** Scanner availability and execution should be replaceable behind `Scanner`, while vulnerability matching can optionally use Trivy servers.

**Decision:** The composition root selects `LocalTrivyScanner` or `ServerTrivyScanner`. Server mode health-checks a pool and leases the healthy server with the least in-flight work (`app/src/infrastructure/scanner/server-pool.ts`). Workers wait for scanner availability rather than knowing Trivy pool policy.

**Current runtime boundary:** In local mode, **Git and the Trivy client run inside the API app container/cgroup**. In server mode, vulnerability matching moves to the external Trivy server, but **Git, the Trivy client, clone, JSON report, and report processing remain local to the app**. Server mode is therefore not scanner-process isolation. See ADR-F02.

**Memory control limitation:** Local Trivy's allocator, vulnerability-database mappings, analysis caches, and file accesses belong to an external Go process and are not controllable by the application's streaming parser. The production flags and Compose Go settings reduce concurrency/output and request earlier garbage collection, but `GOMEMLIMIT` is soft and none is a hard per-process guarantee. The final VS Code run sampled Trivy `VmHWM` at **135,823,360 bytes**, while Node and page cache shared the same 199,999,488-byte effective cgroup ceiling. A hard cgroup can contain that usage by reclaim or termination; it cannot force Trivy to complete every repository within it. This is why large-repository acceptance remains failed even though the streaming parser is bounded.

**Cache experiment:** Trivy documents an in-memory filesystem-scan cache and `fs`/Redis alternatives. Filesystem-cache attempts were inconsistent: one extended-timeout run finished the Linux pipeline with zero CRITICAL and no OOM, but its 201,359,360-byte peak failed the effective limit, while later attempts OOM-killed. Other runs were extremely slow and exposed the now-fixed process-group timeout bug. The backend was not adopted. Redis would be external infrastructure rather than an in-pod bound, and changing `--cache-dir` incorrectly hid the preloaded DB. No path-skipping or cache option is claimed to bound Trivy analysis memory.

### ADR-008: Keep REST and add GraphQL alongside it — Implemented / Accepted

**Context:** The bonus wording could have meant GraphQL instead of REST, while REST is the baseline contract.

**Decision:** REST and `POST /api/graphql` coexist. `app/src/controller/scan-controller.ts` and `graphql-controller.ts` call the same `ScanService`; neither owns scan orchestration or persistence.

**Consequences:** REST clients retain the original contract, and GraphQL clients use `id` rather than REST's `scanId`. Removing either transport is, in principle, transport-only work: routes, schemas, transport validation, and clients may change, but shared services/workers need not change.

### ADR-009: Keep the frontend intentionally minimal — Implemented / Accepted

**Context:** A UI is a bonus, not the primary product boundary.

**Decision:** The small React app in `front/` submits scans, polls every two seconds, and loads 200-finding pages with **Show more** (`front/src/useScan.ts`). Docker serves its compiled static assets through unprivileged Nginx with an `/api` proxy.

**Consequences:** It demonstrates the workflow without becoming a full dashboard or identity-aware client. It has no bearer-token input/forwarding and cannot be used with an app protected by `API_TOKEN`. Loaded pages accumulate in browser state; the UI is not a bounded-total-result viewer.

### ADR-010: Use explicit input and process boundaries, not full identity management — Implemented / Accepted

**Context:** Repository URLs and scanner reports are untrusted, but user authentication/authorization is outside scope.

**Decision:** The domain URL policy accepts configured HTTPS host/path patterns, rejecting credentials, queries, fragments, IP literals, and traversal segments. Git/Trivy use argument arrays with `shell: false`; subprocess output retained for errors is capped. Optional `API_TOKEN` provides one static bearer check for every endpoint except public `GET /health` (`app/src/controller/http-server.ts`). Trivy's token is passed through the client environment.

**Limitations:** There are no users, roles, ACLs, identity provider, per-tenant isolation, or frontend token support. The static token is not a substitute for production authentication, TLS, or authorization.

### ADR-011: Make workspaces job-scoped and cleanup unconditional — Implemented / Accepted

**Context:** Clones and reports can contain sensitive source and large artifacts; failures must not leave indefinite scans or routine workspace debris.

**Decision:** Each job uses `os.tmpdir()/code-guardian/<scanId>/`. The pipeline checks free space, performs a shallow non-interactive clone with timeout and final byte/entry validation, runs Trivy with a configurable 15-minute-default timeout, processes the report, and removes the workspace in `finally`. Startup sweeps orphaned entries before recovery/workers. Active work is aborted on graceful shutdown; queued jobs remain queued, and stale `Scanning` jobs become `Failed` with `SERVICE_RESTARTED` on restart. POSIX children are detached and terminated by their new process-group ID (`-pid`), without the removed nonexistent `process.getpgid` lookup; unit tests and a real shell-plus-child smoke test cover timeout cleanup.

**Tradeoffs:** Clone byte/entry limits use one fresh final logical-file-size walk after Git and before Trivy; there is no recursive polling during Git. This avoids Node/Git filesystem-memory overlap, but oversized data may be fully written before rejection, and the cap is not an instantaneous allocated-block quota. A hard ceiling requires an external workspace quota/device. The startup sweep is safe only under the documented single-instance/shared-workspace assumption.

### ADR-012: Provide a constrained local Compose runtime, not a compliance guarantee — Implemented / Accepted

**Context:** The assignment calls for memory-constrained verification, but external processes share the app's cgroup.

**Decision:** `docker-compose.yml` sets `mem_limit: 200000000`, the same `memswap_limit` (no swap), `NODE_OPTIONS=--max-old-space-size=48 --max-semi-space-size=1`, and `SCAN_WORKERS=1`. Local Trivy inherits `GOMEMLIMIT=64MiB`, `GOGC=25`, `GOMAXPROCS=2`, and `GODEBUG=madvdontneed=1`; these are overridable soft runtime/CPU tradeoffs, not a hard per-process memory boundary. The non-root image includes Git, Trivy 0.77.0, and preloaded vulnerability/Java databases. Separate named volumes hold `/app/data` and `/workspace`.

**Consequences:** Node old-space limits and parser tests do not measure total container usage. Historical real large scans have failed strict whole-container peak checks even when scans reached `Finished`; no universal 200,000,000-byte compliance is claimed. Production workloads need representative measurement and appropriately sized isolation.

### ADR-013: Replace the Prisma runtime with Node 24 `node:sqlite` — Implemented / Accepted

**Context:** Persistence must remain replaceable, but Prisma 7.10.1's generated client and Better SQLite 3 adapter added runtime/native overhead and required the fragile debug-history workaround in ADR-006. Replaceability was already supplied by application-owned ports and `FindingPageQuery`, not by Prisma.

**Decision:** Use Node 24 `node:sqlite` behind the existing `JobStore`, `FindingStore`, `AuditTrail`, and `ScanUnitOfWork` ports. `SqliteDatabase` serializes root operations, supports abort-aware queued finding writes, and runs explicit `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK` transaction scopes. Root writes cannot join unrelated open transactions. SQL mapping, integer unixepoch-ms timestamps, `updatedAt`, atomic multi-row finding batches, and keyset/byte-bounded pages are owned explicitly by infrastructure. Prisma CLI remains for committed migration deployment; generated Prisma Client/runtime packages are removed. The supported local Node/types baseline deliberately moves from 20.19 to Node 24.

**Consequences:** `node:sqlite` remains experimental and its synchronous calls block the event loop during individual bounded SQL operations; keep batches small and rerun performance/acceptance checks on upgrades. All 211 routine tests pass, including migration compatibility, rollback isolation, recovery, and aborted lock-wait writes. The final memory child measured 17.27 MiB sampled heap and 93.44 MB max RSS versus roughly 28 MiB and 130–140 MB with Prisma, but this is process-local evidence. Whole-pipeline WSL acceptance is not implied and currently remains unmet, and PostgreSQL/multi-replica support remains a separate provider/dialect/concurrency project.

### ADR-F01: Retain all severities and add severity filtering — Proposed / Future

**Context:** Retaining every validated severity and filtering by a `severity` query parameter is desirable, but current code is strictly CRITICAL-only.

**Proposed direction:** Introduce a severity-aware domain finding and validation policy, persist supported severities, and add explicit severity filtering to the API contract. Preserve pagination and streaming rather than collecting all matches in memory.

**Compatibility work and consequences:** This requires coordinated changes to `CriticalVulnerability` and its validators, report processing, Prisma mapping, REST/GraphQL arguments and response naming/compatibility, tests, and fixtures. Although the database column is already a string, query indexes/migrations and data semantics need review. Retaining all severities increases batch/page filtering work, database size, network output, and potentially memory pressure; the existing CRITICAL-count and memory acceptance expectations must be redesigned. None of this is implemented.

### ADR-F02: Isolate Git and scanner execution from the API — Proposed / Future

**Context:** Git and Trivy memory can dominate the API cgroup, and server mode still leaves clone/client/report work local.

**Recommendation:** For production, move cloning and scanning to separately deployed, resource-limited workers/scanners with their own workspaces, cgroups, quotas, timeouts, and lifecycle. Use an explicit job/artifact handoff and preserve bounded report transfer/processing.

**Consequences:** This adds queueing, artifact retention/deletion, authentication, observability, failure/recovery, and deployment complexity. It is a production recommendation, not current behavior; merely enabling Trivy server mode does not accomplish it.

### ADR-F03: Support horizontal scale and production identity deliberately — Proposed / Future

**Context:** SQLite and startup workspace recovery are single-instance choices, and static bearer authentication is minimal.

**Proposed direction:** Before replicas, design PostgreSQL migrations and dialect queries, transactional row locking/claim semantics, and workspace ownership. Add external TLS and an identity/authorization system if multi-user operation is required.

**Consequences:** These are separate persistence, deployment, and security projects—not configuration switches or implicit features of the current ports.

### ADR-F04: Expose audit history and support cancellation — Proposed / Future

**Context:** Every state transition is already persisted in `job_events`, but no public audit query API was requested. Cancellation was also not requested and is not implemented, although a stale or unwanted scan can otherwise continue consuming resources.

**Proposed direction:** Add bounded audit-history queries over the existing events. Add an authorized cancellation operation for queued and running scans, with explicit terminal-state semantics, worker claim-race handling, subprocess abortion, cleanup, and audit events.

**Consequences:** Audit querying can reuse the existing persistence boundary. Cancellation requires coordinated controller, service, worker, and subprocess changes; shutdown abortion alone is not user-requested cancellation.

### ADR-F05: Investigate a genuinely bounded streaming shallow clone — Proposed / Research

**Context:** The entire pipeline, including cloning, must fit the exact 200,000,000-byte runtime target. Standard Git already performs `--depth 1 --single-branch` with bounded pack/cache settings, but real Linux clone/checkout attempts were OOM-killed. Split checkout and `checkout.workers=1` isolated failures but did not pass and were not promoted.

**Proposed direction:** First measure maintained embeddable Git implementations for real shallow-clone correctness and stage/whole-pipeline cgroup memory. Only if none meets the boundary, consider a small native streaming cloner behind `RepositoryCloner`. It would stream smart-HTTP/pack input to disk, use bounded buffers and disk-backed object/delta indexes, verify pack/object/ref integrity, and securely check out the complete requested shallow revision with explicit file/byte/depth quotas, cancellation, and cleanup. It must preserve a defensible Git-clone contract; downloading an archive or omitting source files is not equivalent.

**Consequences and acceptance:** Smart HTTP negotiation, shallow semantics, ref/ofs deltas, thin packs, arbitrary delta chains, huge objects, object hashing, pack checksums, tree/path/symlink safety, executable modes, errors, and interrupted cleanup make this security-sensitive infrastructure rather than a small parser exercise. A **5–10 MB process-memory goal is aspirational and unproven**, especially for a Node-hosted implementation; arbitrary repositories require disk-backed algorithms and measured limits rather than a fixed-RSS promise. On 2026-12-05, an isolated C helper using libgit2 1.9.0 with depth 1, one branch, and no tags was OOM-killed while cloning Linux at a 100,000,000-byte/no-swap limit. It recorded a 114,184,192-byte peak against a 99,999,744-byte effective limit and only 681,435,355 apparent bytes, so default libgit2 behavior is not a 100 MB solution. This does not determine whether a tuned 200 MB helper can pass. A follow-up profile disabled caching, limited mmap windows/mappings, and capped pack object count/size. It still OOM-killed at 100 MB, with a 115,658,752-byte peak. At 200,000,000 bytes it completed a shallow Linux clone and full checkout at revision `b95a6d4916b4ac6812a0d7b848b04d3bff185d83`, producing 1,992,123,388 apparent bytes and 97,307 regular files without OOM. Nevertheless, its 202,362,880-byte peak exceeded the effective limit by 2,363,392 bytes. This is a completed clone but a failed resource verdict, not evidence that Node and Trivy can share that budget. A pinned gitoxide/gix 0.62.0 shallow-clone helper was also tested at 100,000,000 bytes/no swap on 2026-12-06. It indexed 103.8k objects and decompressed 1.4 GB before being OOM-killed with exit 137; its 101,380,096-byte peak exceeded the effective limit by 1,380,352 bytes and no revision resolved. Its recognized controls include operation/pack/checkout threads, `GIX_PACK_CACHE_MEMORY`, `GIX_OBJECT_CACHE_MEMORY`, `core.bigFileThreshold`, and `GIT_ALLOC_LIMIT`; C-Git's packed-Git mmap settings are not applicable. A tuned one-worker/1 MB-cache run reached checkout and 680,426,532 residual bytes but still OOM-killed at a 102,256,640-byte peak. Compare correctness, duration, network, disk, and whole-pipeline peak against standard Git on NodeGoat, VS Code, Linux, malformed responses, and adversarial archives/repositories. No custom cloner is currently implemented.

### ADR-F06: Require full-pipeline proof before adopting restrictive Git profiles — Proposed / Research

**Context:** Standard Git remains the production cloner. Its documented 64-bit defaults include 1 GiB pack mmap windows, a 32 TiB mapped-pack limit, and 96 MiB delta-base cache per thread. By contrast, `pack.windowMemory` and `pack.deltaCacheSize` document pack creation through `git pack-objects`, not a reliable received-clone ceiling. `checkout.workers=1` is already the default.

**Experiment:** An isolated Debian/Git 2.47.3 helper cloned and fully checked out Linux at depth 1 with restrictive core pack/mmap/delta/big-file settings. The 100,000,000-byte run completed without OOM but peaked at 107,307,008 bytes against a 99,999,744-byte effective limit. A more aggressive 1-byte/1 MiB cache profile also completed but was worse at 108,417,024 bytes. The better profile at 200,000,000 bytes completed without OOM but peaked at 213,307,392 bytes against 199,999,488 bytes. All three runs resolved shallow revision `b95a6d4916b4ac6812a0d7b848b04d3bff185d83` and produced approximately 1.99 GB and 97,320 files. Details live in `verification/experiments/git-clone/README.md`.

**Decision and consequences:** The restrictive profile is enabled as a measured candidate, not as accepted large-repository compliance. Its initial full Linux run OOM-killed during clone. Removing recursive polling while retaining one final enforcing walk then allowed a complete **2,019,042,055-byte** shallow clone and checkout at revision `0fbf78feb38a18c9eb49f67ad3d3095d11c46295`; Trivy subsequently started and the container OOM-killed during that phase, with a 201,859,072-byte peak. A Go32/GOGC10/GOMAXPROCS1 override also OOM-killed during Trivy and was not adopted. Two real NodeGoat scans with final-only walking finished with 12 CRITICAL findings each, but their peak reached the limit with zero headroom. The clone-phase improvement is real; the remaining local-Trivy/Node/page-cache boundary is unresolved. With `node:sqlite` and Trivy's filesystem cache, a full Linux run reached `Finished` without OOM, but its best 200,597,504-byte peak still failed by 598,016 bytes. Default-cache OOM, Node/Go reductions, two-stage SBOM, parent `memory.high`, and `.git` skipping did not yield a strict pass. Continuous `vmtouch` eviction became unhealthy from thrashing and was stopped. Strict 200 MB Linux acceptance remains unmet.

## Architecture overview and dependency direction

```text
React bonus UI (front/)
          |
          v
Fastify controllers ---- REST /api/scan, /api/scan/:scanId
(app/src/controller/)  \-- GraphQL POST /api/graphql, /health, /ready
          |
          v
Services + ports (app/src/service/, app/src/service/ports/)
          |                         ^
          v                         | implements
Domain policy                 Infrastructure adapters
(app/src/domain/)             Node 24 `node:sqlite`/SQLite, Git, Trivy, filesystem,
                              stream-json, subprocess, Pino
          ^
          |
Workers (app/src/worker/) -> ScanLifecycle + ScanPipeline + ReportProcessingService

Configuration: app/src/config/env.ts
Composition root and adapter selection: app/src/index.ts only
```

Dependencies point toward domain/service contracts. Controllers do not run clone/scan work; workers do not implement HTTP or Trivy-server scheduling policy; infrastructure may depend inward on domain types and service ports. The main modules under `app/src/` are:

- `domain/`: exact scan states/error codes, finding validation, repository URL policy.
- `service/`: submission batching, metadata/result queries, lifecycle, readiness, report processing, operation gates.
- `worker/`: bounded polling/claiming and scan-pipeline orchestration.
- `controller/`: HTTP validation/authentication, REST streaming, GraphQL schema/cost controls, probes.
- `infrastructure/`: concrete external-tool and persistence adapters.

## Request and query pipeline

1. `FastifyWebServer` applies Helmet and the optional bearer hook. Fastify validates request shape and size limits.
2. `ScanService` applies `RepositoryUrlPolicy`. `ScanSubmissionBatcher` bounds pending submissions and durable queued jobs, then persists at most 100 jobs plus `Queued` events per serialized transaction.
3. REST returns **202** `{ "scanId": "...", "status": "Queued" }`; the GraphQL mutation returns the equivalent `id`/`status` without waiting for Git or Trivy.
4. `GET /api/scan/:scanId` returns exactly `Queued`, `Scanning`, `Finished`, or `Failed`. Failed jobs include stable `errorCode` and human-readable `error`; finished jobs include `criticalVulnerabilities`.
5. `API_CONCURRENCY` gates metadata/finding reads. REST can stream the complete finished result through internal pages or return an explicit cursor page. GraphQL always pages finished findings. The optional UI polls every two seconds and requests pages of 200.

The HTTP server also caps simultaneous connections at 1,024. Overloaded submissions return 503 rather than entering an unbounded in-memory queue.

## Worker pipeline

```text
startup: sweep orphaned workspaces -> fail stale Scanning jobs -> start workers
                                                                      |
                                                                      v
wait for scanner availability -> atomically claim Queued as Scanning
  -> prepare workspace and check free space
  -> shallow Git clone (timeout + observed byte cap)
  -> local Trivy OR external-server Trivy client -> report.json
  -> stream vulnerabilities -> validate CRITICAL -> append bounded batches
  -> finally remove clone and report workspace
  -> commit Finished + audit event
```

Errors are classified by stage into stable codes such as `CLONE_TIMEOUT`, `CLONE_SIZE_EXCEEDED`, `SCAN_FAILED`, `REPORT_PROCESSING_FAILED`, `DISK_FULL`, and workspace failures. The pipeline attempts to persist `Failed` plus its audit event; if persistence fails, it retains the failure in a bounded worker-local retry set and workers retry it before claiming more work. Startup recovery still marks interrupted `Scanning` jobs as failed. A cleanup failure can turn otherwise successful scan work into `WORKSPACE_CLEANUP_FAILED`. Mid-scan server failures are not automatically retried.

## Persistence and API model

Node 24 `node:sqlite` provides the production database runtime. Prisma CLI 7.10.1 applies `app/prisma/schema.prisma`'s committed migrations, but Prisma Client/Better SQLite 3 are not imported by the application. The default local database is `app/data/code-guardian.db`.

| Table | Role |
| --- | --- |
| `jobs` | Repository URL, durable queue state, timestamps, and terminal failure fields. |
| `vulnerabilities` | Findings linked to a job with cascade deletion; the domain currently exposes only CRITICAL rows. |
| `job_events` | Durable state-transition audit history linked to a job. |

`ScanUnitOfWork` makes job state and audit writes atomic. `SqliteDatabase` serializes root operations so they cannot join unrelated transactions, and aborted queued finding writes do not execute after release. Finding insertion uses atomic multi-row statements bounded to 500 findings/1 MiB through `FindingStore`. Stable keyset pages use `(jobId, id)` ordering, a bounded one-row-lookahead SQLite query in `sqlite-finding-page-query.ts`, and cumulative byte accounting in `SqliteFindingStore`. Integer unixepoch-ms timestamps remain compatible with existing Prisma-created rows. These choices keep storage replacement architecturally contained, but PostgreSQL still requires real provider/schema/migration/dialect and concurrency work.

## Memory and streaming boundaries

| Boundary | Current mechanism |
| --- | --- |
| Report input | File stream with 64 KiB default read chunks, parser/filter/streamer pipeline, and backpressure. |
| Raw JSON | Default 1 MiB maximum per scalar and per individual vulnerability, checked before parser materialization, plus a maximum container depth of 100. |
| HTTP admission | At most 1,024 connections, one request per socket, a 16 KiB global body limit (8 KiB for REST submission), and bounded read-operation waiters with abort cancellation. |
| Ingestion | At most 500 findings and 1 MiB retained-finding accounting per batch. |
| Stored-result reads | Keyset pages limited to 500 findings and 1 MiB accounting. |
| REST output | Internal pages streamed incrementally for full responses; explicit pages bounded. |
| GraphQL output | Bounded finding pages plus root-field, mutation, depth, finding, and expanded-response-field budgets. |
| Submission/work | Bounded pending/durable queues, serialized batches of 100, 1,024 connections, and `SCAN_WORKERS`. |

These controls bound specific application data structures, not total RSS, database growth, response duration, or external-process memory. The clone byte monitor is not a hard filesystem quota.

## Deployment and runtime boundaries

- **Local process:** Node.js `>=24 <25`, npm, Git, and reviewed Trivy 0.77.x are host prerequisites. The app listens on `0.0.0.0:3000` by default.
- **Compose app:** Startup applies committed migrations. `/app/data` holds SQLite state; `/workspace` is `TMPDIR` and holds scan workspaces. Keep both mounts for durable local operation.
- **Optional Trivy server profile:** Runs outside the app memory limit and has its own cache; the local client/clone/report boundary remains as described in ADR-007.
- **Optional frontend:** A separate Compose project joins the app network and proxies `/api`; it does not manage the app lifecycle.
- **Deployment scope:** One active app instance per database/workspace root. No Kubernetes manifests, distributed queue, per-scan sandbox, or production identity deployment is present.

## Verification strategy

1. **Routine application suite:** `cd verification && npm test` includes strict source/test type-checking, unit/component tests, and the memory regression. The regression streams 10,001 mixed-severity findings through production report processing and the real Node 24 `node:sqlite`/SQLite store in a `--max-old-space-size=64 --max-semi-space-size=1` child, requires 2,501 stored CRITICAL findings, and enforces batch, sampled-heap (48 MiB), and maximum-RSS (192 MiB) budgets.
2. **525 MiB fixture self-test:** Uses the production report reader/service and an isolated temporary SQLite database; compares stored/parsed counts without loading all findings. The documented command uses `--max-old-space-size=150 --max-semi-space-size=1`, retaining the assignment's old-space limit with the constrained runtime's semi-space setting. See [Getting Started](getting-started.md#run-the-checks).
3. **Whole-container acceptance:** From WSL, `bash verification/scripts/memory/verify-wsl.sh all` exercises cgroup limits/accounting, negative control, HTTP load, fixture, local/server scans, and failure paths. `large-scan` is intentionally separate. A final Node RSS value or the process-only self-test is not whole-container evidence.
4. **Frontend:** `cd front && npm test && npm run build` verifies the minimal client and production build.
5. **Operational benchmarks:** The independent `bench/` package and WSL wrappers provide bounded load/soak/real-scan evidence; see the [full README](../README.md#benchmark-corpus-and-profiles).

**Author-reported historical observations—not freshly verified for this document:** the self-test passed with old-space limits of 150, 100, and 64 MB, using roughly 45–50 MB heap with the Prisma 7 workaround versus roughly 14 MB with Prisma 6. These figures predate the current 1 MiB semi-space setting and are not current benchmark evidence or whole-container acceptance results; the maintained command is documented above.

## Limitations and future-work summary

The current service is CRITICAL-only, single-instance, minimally authenticated, and dependent on local Git/Trivy client execution. Its full REST response can be arbitrarily large even though output is streamed. Trivy reports and clones require disk, clone-size observation is not a hard quota, and real scans can exceed the configured cgroup budget. The highest-value future work is isolated scanner workers (ADR-F02), followed by an explicitly designed all-severity/filtering contract (ADR-F01); horizontal persistence and identity changes must be engineered rather than assumed from the ports.
