# Code Guardian — Design Decisions

This document records the agreed design for the Code Guardian service, including
assumptions and trade-offs made where the assignment brief
(`docs/Backend - Gadi .pdf`) is silent or ambiguous. Each entry notes what the
brief required versus what we decided.

## Scope

- **Ship:** core REST backend only (scan submission, status polling, streaming
  pipeline, cleanup, error handling).
- **Out of scope:** React frontend (Bonus A), GraphQL (Bonus B — noted below),
  Docker Compose memory-limit bonus (Bonus C).
- The brief leaves "store" undefined and never asks for durability; we
  deliberately exceed it with a real database (see Persistence) because the
  target is a production-shaped service, while keeping the graded core
  (memory, streams, error handling, types) simple and isolated.

## API contract

- `POST /api/scan` — accepts only `https://github.com/...` URLs (WHATWG `URL`
  parsing; no credentials-in-URL, no IP-literal hosts). Invalid input → 400.
  Valid input → **202** with `{ "scanId": "<uuidv4>", "status": "Queued" }`.
  Never blocks on cloning or scanning.
- `GET /api/scan/:scanId` — unknown ID → **404** `{ "error": "..." }`.
  Status is exactly one of `Queued`, `Scanning`, `Finished`, `Failed`.
  `Failed` jobs carry an `error` message field. `Finished` jobs carry the full
  list of critical vulnerabilities using Trivy's own field names
  (`VulnerabilityID`, `PkgName`, `InstalledVersion`, `FixedVersion`, `Title`,
  `Severity`). Pagination of that list is documented as future work.
- Cloning is folded into `Scanning` — the brief defines no separate state.
- `GET /health`, `GET /ready` for 24/7 operation.
- **Auth:** optional bearer token via `API_TOKEN` env var; when set, all
  endpoints except `/health` require it. No user management or ACLs — the
  brief never asks for them and production authn/authz belongs at an API
  gateway (documented, not implemented).
- Default port 3000 (`PORT` env).

## Layering (GraphQL-ready)

> **Note:** the architecture style here is requirement-driven — the brief
> explicitly asks for controller/service/worker separation, and that graded
> constraint dictates the layered shape. In a production setting, better
> fits exist for this kind of workload (e.g. event-driven job processing on
> a real message broker, or a fuller hexagonal/ports-and-adapters split once
> multiple transports and backends are needed). We deliberately adopt the
> required layering in its leanest form (plain interfaces + constructor
> injection, no DI framework or DTO-mapping layers), while the scan pipeline
> inside the worker layer follows a pipes-and-filters shape (clone → scan →
> parse → filter → store as composable streaming stages).

- `controller/` (Fastify adapters) → `service/` (transport-agnostic
  `ScanService.submitScan(url)` / `getScan(scanId)`) → `worker/` (pipeline).
- A future GraphQL API (Bonus B) becomes resolvers calling the same service
  layer; nothing below the transport changes.

## Persistence

- **SQLite via Prisma**, DB file at `./data/code-guardian.db`, migrations
  committed. Access goes through a repository interface so PostgreSQL can be
  swapped in later (required for multi-replica scaling; SQLite cannot do
  `SKIP LOCKED`-style job claiming).
- **`jobs` table is the queue.** Restart recovery: jobs left in `Scanning` at
  startup are marked `Failed` ("service restarted"); `Queued` jobs resume
  automatically.
- **`vulnerabilities` table** — CRITICAL findings, streamed from the parser
  and written in batches of ~500 rows so memory stays bounded even if the
  CRITICAL subset is itself huge (an edge case the brief does not address).
- **`job_events` table** — persisted audit trail of every state transition.
- Single app instance only; multi-replica deployment is documented future
  work (needs DB job-claiming + PostgreSQL).

## Worker pool

- In-process pool, size from `SCAN_WORKERS` env, **default 2**.
- Sizing rationale (documented in README): per-scan cost is a few MB of
  stream-parser buffers plus one `trivy` client process (tens of MB for fs
  scans); 2 workers stay comfortably inside a 150 MB heap / 256 MB pod.
  Production sizing comes from load tests, hence the env var.

## Scanner

- One `Scanner` interface, two execution modes (`TRIVY_MODE`):
  - **`local` (default):** spawn `trivy fs --format json --output <file> <dir>`
    from PATH via `child_process.spawn` with an argument array (no shell, so
    no URL injection).
  - **`server`:** `TRIVY_SERVERS` is a configurable comma-separated list of N
    server URLs (`http://` or `https://`); the worker runs
    `trivy fs --server <url>` as a client. The clone and the JSON report stay
    local to the worker; only vulnerability matching happens server-side
    (verified against Trivy client/server docs).
- **Severity filtering is done in Node** (stream-json), not via Trivy's
  `--severity` flag — the brief's "filter and store only CRITICAL" step is
  the graded exercise.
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

## Pipeline, memory, cleanup

- `stream-json` with `streamArray` — object-by-object over
  `Results[].Vulnerabilities[]`. Never `fs.readFile`/`JSON.parse` on results
  (pass/fail criterion).
- Each scan gets a workspace `os.tmpdir()/code-guardian/<scanId>/`; clone and
  JSON report live there and are deleted in a `finally` block on **every**
  outcome — success, Trivy failure, clone failure, disk-full, parse error.
- Clone: `git clone --depth 1 --single-branch`, `GIT_TERMINAL_PROMPT=0`,
  credential helpers disabled, 5-minute timeout.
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

- `scripts/generate-fixture.ts` fabricates a 500 MB+ Trivy-shaped JSON (a
  real NodeGoat scan is far too small to exercise the OOM requirement — the
  brief assumes 500 MB but provides no such asset).
- README documents the self-test:
  `node --max-old-space-size=150 dist/index.js` plus the fixture-based
  parse-stage test.

## Micro-defaults

Node 20 LTS · TypeScript 5.x `strict` · ESM modules · npm with committed
lockfile.
