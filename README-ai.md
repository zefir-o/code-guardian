# Code Guardian

> Agent and reviewer reference: detailed setup, configuration, verification commands, architecture links, and retained memory evidence. For the short human quick start, use [README.md](README.md).

Code Guardian is an asynchronous Node.js/TypeScript backend that clones GitHub repositories, runs Trivy, streams the JSON report, and stores only `CRITICAL` vulnerabilities. It uses Fastify for HTTP, SQLite through Node 24 `node:sqlite` for durable jobs and findings, and `stream-json` for bounded-memory report processing.

**Documentation:** [Getting Started](docs/getting-started.md) · [Architecture Overview](docs/solution-architecture.md) · [C4 Diagrams](docs/c4-architecture.md) · [Technical Reference](docs/solution-architecture-reference.md)

## Requirements

- Node.js 24 or later (tested with Node.js 24.14.1; `node:sqlite` is experimental)
- npm
- Git on `PATH`
- Trivy **0.77.x** on `PATH` for local mode

Pin Trivy to a reviewed 0.77.x release; do not install `latest`. The pin follows the March 2026 supply-chain incident involving malicious Trivy v0.69.4 ([GHSA-69fq-xp46-6x23](https://github.com/advisories/GHSA-69fq-xp46-6x23)). Download release archives from the [Trivy releases page](https://github.com/aquasecurity/trivy/releases) and verify the release checksum before adding the binary to `PATH`.

For example, on 64-bit Windows, download `trivy_0.77.0_windows-64bit.zip` from the v0.77.0 release, verify its SHA-256 checksum against `trivy_0.77.0_checksums.txt`, extract it, and add the extraction directory to `PATH`.

## Install and run

The application package and Docker build context live in `app/`. Run application npm commands from that directory:

```sh
cd app
npm ci
npm run prisma:deploy
npm run build
trivy --version
npm start
```

The server listens on `0.0.0.0:3000` by default. Prisma applies the committed migration to `app/data/code-guardian.db`; the `app/data/` directory is local runtime state and is not committed. Set `CODE_GUARDIAN_DATABASE_URL` to use another SQLite file for both migrations and the running service. Relative `file:` paths are resolved from the application package directory, independently of the process working directory.

For development with automatic reloads from `app/`:

```sh
npm run dev
```

## Optional scan frontend

The small React interface in `front/` submits repository URLs, polls every two seconds, and displays critical vulnerabilities in 200-finding pages with **Show more**. It validates API responses and retries network errors, HTTP 5xx, and HTTP 404 up to three times with 2, 4, and 8-second backoff. Start the application first using the commands above, then open another terminal and run:

```sh
cd front
npm ci
npm run dev
```

Open http://localhost:5173. Vite proxies `/api` to `http://localhost:3000` by default; set `API_PROXY_TARGET` if the local application listens elsewhere.

Run the frontend tests and production build from `front/` with:

```sh
npm test
npm run build
```

To run the frontend beside the application through WSL:

```sh
wsl.exe -d Ubuntu
cd /path/to/code-guardian
docker compose up -d app
curl http://localhost:3000/ready
docker compose -f docker-compose.front.yml up -d --build frontend
```

Open http://localhost:5173. The frontend image runs `npm run build` in a Node build stage and serves the resulting static assets from unprivileged Nginx. Its runtime configuration provides SPA fallback and proxies `/api` without changing request paths, matching local Vite behavior. The separate frontend Compose project only manages its own `frontend` service and joins the application's existing external network; it does not start, stop, or reconfigure the application. Stop only the frontend with:

```sh
docker compose -f docker-compose.front.yml stop frontend
```

`FRONT_PORT` changes the host port, for example `FRONT_PORT=5174 docker compose -f docker-compose.front.yml up -d frontend` publishes the UI at http://localhost:5174. `APP_NETWORK` defaults to `code-guardian` and must match the application's network when customized. The container's `API_PROXY_TARGET` defaults to `http://app:3000` and can be overridden for another reachable application address. Local `npm run dev` continues to use Vite and its existing proxy configuration.

This frontend does not accept or forward bearer tokens. It cannot use an application configured with `API_TOKEN`; use the documented API requests with an `Authorization: Bearer <API_TOKEN>` header instead.

## Constrained Docker runtime

`app/Dockerfile` uses separate Trivy-download, application-build, production-dependency, and runtime stages. The final image contains compiled JavaScript, production dependencies with the migration CLI and no Prisma Client runtime, committed migrations, the fixture generator, and the supported memory-acceptance scripts; it does not retain the application TypeScript source tree or general build toolchain. It installs Git and curl, downloads Trivy **0.77.0** with SHA-256 verification against the release checksums, and preloads the vulnerability and Java databases. Compose uses `./app` as the build context, so repository documentation, OpenSpec files, and other root-level tooling are not part of the application build. The container applies committed migrations and runs as the non-root `node` user. Containerized scans use the image's Git and Trivy, not host installations.

The Compose application uses:

- `mem_limit: 200000000` and `memswap_limit: 200000000` (no swap);
- `SCAN_WORKERS=1` and `API_CONCURRENCY=16`;
- `NODE_OPTIONS=--max-old-space-size=48 --max-semi-space-size=1` for the application;
- `GOMEMLIMIT=64MiB`, `GOGC=25`, `GOMAXPROCS=2`, and `GODEBUG=madvdontneed=1` for the local Trivy Go runtime, all overridable through Compose. These trade CPU for lower retained heap and runtime concurrency. `GOMEMLIMIT` is a soft runtime target, not a hard process limit; the cgroup limit remains the enforcement boundary;
- Prisma migration commands use `--max-old-space-size=48 --max-semi-space-size=1` in Linux/Docker and 56 MiB old space in Windows verification;
- `TRIVY_SKIP_DB_UPDATE=true` and `TRIVY_SKIP_JAVA_DB_UPDATE=true` because the databases are already in the image;
- `SHUTDOWN_TIMEOUT_MS=30000` and `stop_grace_period: 40s`, allowing cooperative cancellation and cleanup to reach their final deadline before Docker forces termination.

The numeric value is intentional: Compose `200m` means 200 MiB (209,715,200 bytes), whereas this configuration requests exactly 200,000,000 bytes. On the measured 4,096-byte-page WSL kernel, the effective cgroup limit is **199,999,488 bytes** after page alignment. The harness verifies both Docker's exact configured values and the effective limit.

### Base-image and vulnerability-data provenance

The app, benchmark, and frontend Node build stages use the same reviewed `node:24.14.1-bookworm-slim` multi-architecture OCI index digest. The frontend runtime uses a digest-pinned `nginxinc/nginx-unprivileged:1.30.6-alpine` index, and the optional Trivy server uses a digest-pinned `aquasec/trivy:0.77.0` index. The Node and Nginx indexes retain both `linux/amd64` and `linux/arm64`; the app Dockerfile's Trivy download mapping therefore remains multi-architecture.

Refresh these pins deliberately: select reviewed release tags, resolve their registry **index** digests (for example with `docker buildx imagetools inspect`), verify the required platforms, update every affected Dockerfile/Compose reference together, and run the routine builds/tests plus the Docker and WSL acceptance checks. Do not replace an index with an architecture-specific child digest. Rebuilding also refreshes unpinned APT package updates; APT snapshots are intentionally not part of this local build.

Trivy vulnerability and Java DB contents are intentionally fresh at image-build time rather than controlled, version-locked artifacts. Rebuild the image to refresh them; non-container local scans retain Trivy's normal update behavior. The memory runner adds `trivyProvenance` to its existing JSON evidence, including the client version, vulnerability/Java DB versions and timestamps, and configured server `/version` metadata. Missing optional metadata is reported as `unavailable` and does not alter scan results. If offline or byte-reproducible scanner data becomes a requirement, introduce a separately reviewed DB artifact and verification process instead of assuming the live downloads are reproducible.

### Application data and scan-workspace storage

Compose mounts the complete application data directory at `/app/data` and sets `TMPDIR=/workspace`, so scan clones/reports use `/workspace/code-guardian/` independently of SQLite. The defaults are the named volumes `app-data` and `app-workspace` (resolved as `code-guardian_app-data` and `code-guardian_app-workspace` in the default project). Keeping the project name and `app-data` key preserves the existing default database identity; recreating the container with the same mount reuses committed jobs, findings, and events.

For host storage, set each source to an absolute directory path:

```sh
APP_DATA_SOURCE=/srv/code-guardian/data \
APP_WORKSPACE_SOURCE=/srv/code-guardian/workspace \
docker compose up -d app
```

Mount the **whole** data directory, not only `code-guardian.db`, so SQLite WAL/shared-memory sidecars remain beside the database. The default database URL is `file:/app/data/code-guardian.db` in the container, so the file is created directly on this host bind mount. To use another filename on the same mount, set `CODE_GUARDIAN_DATABASE_URL=file:/app/data/<filename>.db`; migrations and the application will select that same file. Both host directories must already exist and be writable by container UID 1000; startup or scan preparation fails visibly instead of switching to image-local storage. The application and workspace directories may be on different filesystems. Provision any capacity-limited workspace device, filesystem, or quota outside Compose, then pass its writable directory through `APP_WORKSPACE_SOURCE`; Compose does not impose a portable byte limit on a named volume or bind mount.

`docker compose down` preserves named volumes. `docker compose down --volumes` deliberately deletes the application's named data and workspace volumes along with other project volumes, so use it only when that history is disposable. Persistent workspace contents can be inspected or cleared independently after abnormal container loss without touching the database volume.

The verification-only `disk-full` service is defined separately in `docker-compose.verification.yml` and mounts a writable 1 MiB `tmpfs` at `/workspace`. This is deterministic failure injection, not evidence that Compose enforces real disk capacity or that a physical limited device was tested. To run it instead of the normal `app` service, load both Compose files and enable its profile:

```sh
docker compose -f docker-compose.yml -f docker-compose.verification.yml --profile verification up -d disk-full
```

The normal `docker compose up -d app` workflow does not load the verification override.

### Build and run through WSL

From the repository checkout in WSL Ubuntu:

```sh
wsl.exe -d Ubuntu
cd /path/to/code-guardian
bash verification/scripts/memory/verify-wsl.sh build
docker compose up -d app
curl http://localhost:3000/ready
```

For a checkout at another location, change only the mounted repository path. The `build` command builds through Compose, starts a fresh application, checks `/ready`, runs `git --version` and `trivy --version` inside it, and stops it. The subsequent `up` starts the normal local-mode service on port 3000.

### Whole-container acceptance

Run the complete suite through WSL after building:

```sh
bash verification/scripts/memory/verify-wsl.sh all
```

Individual commands are `missing-accounting`, `negative-control`, `limits`, `http-load`, `fixture`, `local`, `local-200m`, `large-scan`, `server`, and `failures`. Results are written as structured JSON under `tmp/memory-evidence/`. Every positive workload runs in a fresh container with anonymous database and workspace volumes; `disk-full` uses its verification tmpfs instead. The runner uses cgroup v2 `memory.max`, `memory.swap.max`, and `memory.peak`, with v1 limit/swap/`memory.max_usage_in_bytes` fallbacks. Docker's OOM and exit state are checked on the host. Missing accounting, incorrect enforcement, OOM, a peak above the effective limit, incorrect results, and incomplete cleanup all fail.

For explicit local-mode profiles at **256,000,000 bytes** and the stricter **200,000,000-byte** target, run:

```sh
bash verification/scripts/memory/verify-wsl.sh build
bash verification/scripts/memory/verify-wsl.sh local-256m
bash verification/scripts/memory/verify-wsl.sh local-200m
```

The `local-256m` and `local-200m` services are defined in `docker-compose.verification.yml` behind the `verification` profile. They use local Trivy mode, one scan worker, dedicated verification volumes, no published ports, and exact memory/memory+swap limits. Each command produces two independent evidence files under `tmp/memory-evidence/`:

- `local-256m-scan.json` or `local-200m-scan.json`: two real Git clone → local Trivy → application API scans, with Git, Trivy, Node, SQLite, and helpers inside the same constrained container.
- `fixture-256m.json` or `fixture-200m.json`: parsing of a 525 MiB JSON report in the local-mode image under the same limit. A separate, unconstrained generator container creates the fixture first; the measured container mounts it read-only, so fixture-generation memory and write-cache pressure are excluded from the parser evidence.

These are complementary proofs: the real scans do not generate a 500 MiB report, and Trivy is idle while the synthetic fixture is parsed. The profiles therefore test local Git/Trivy/application operation and large-report parsing, but do **not** claim that Trivy generated the 525 MiB fixture or that a real 500 MiB-producing scan fits.

The 2026-12-05 pre-restrictive-Git standard-acceptance evidence is under `tmp/memory-evidence/all-final-20261205/`. The complete `all` command exited zero with that image and runtime policy:

| Standard workload | Correctness | Whole-container peak | Headroom |
| --- | --- | ---: | ---: |
| 10K GET + 10K POST external-client load | All responses and persisted counts correct | 167,489,536 bytes | 32,509,952 bytes |
| 525 MiB fixture | 16,421 CRITICAL processed; cleanup | 199,999,488 bytes | 0 bytes |
| Two local NodeGoat scans | 12 CRITICAL each; Finished; cleanup | 144,826,368 bytes | 55,173,120 bytes |
| Two server-mode NodeGoat scans | 12 CRITICAL each; Finished; cleanup | 157,523,968 bytes | 42,475,520 bytes |
| Scanner failure | Expected `SCAN_FAILED`; cleanup | 108,126,208 bytes | 91,873,280 bytes |
| Real 1 MiB clone cap | Expected `CLONE_SIZE_EXCEEDED`; cleanup | 109,178,880 bytes | 90,820,608 bytes |
| Writable 1 MiB workspace | Expected preparation failure; cleanup | 105,922,560 bytes | 94,076,928 bytes |

After enabling the restrictive Git profile on 2026-12-06, two real local NodeGoat scans again finished with 12 CRITICAL each and cleanup, but the peak reached **199,999,488 bytes with zero headroom** (`tmp/memory-evidence/local-restrictive-production-20261206/`). Final-only walking produced the same correct result and zero-headroom peak (`tmp/memory-evidence/local-final-walk-only-20261206/`). These regressions do not reproduce the earlier `all` command and do not establish additional safety margin.

The missing-accounting check was correctly inconclusive, and the deliberate over-limit allocation was OOM-killed with exit 137 as required. None of these standard workloads includes the separate VS Code or ≥1 GiB Linux attempts below; their failures remain authoritative for those workloads.

Latest recorded 2026-12-04 profile results after moving verification outside `app/` are deliberately mixed and must not be summarized as blanket compliance:

| Workload | Functional result | Resource result |
| --- | --- | --- |
| Two local scans at 200 MB | 12 CRITICAL each; `Finished`; cleanup | **Failed**: 200,257,536-byte peak; 258,048 bytes over the effective limit |
| Two local scans at 256 MB | 12 CRITICAL each; `Finished`; cleanup | **Failed** in repeated runs; latest recorded peak was 256,131,072 bytes |
| Prepared 525 MiB fixture at 200 MB | 16,421 CRITICAL persisted; cleanup | Passed at 199,999,488-byte effective limit; **zero headroom** |
| Prepared 525 MiB fixture at 256 MB | 16,421 CRITICAL persisted; cleanup | Passed at 256,000,000-byte limit; **zero headroom** |

The fixture size was 550,505,078 bytes in each run. Filesystem page cache contributes to the whole-container peak. An experimental soft reservation did not resolve the real-scan peak failure and was removed. Earlier isolated passes are historical only; current evidence files and their `outcome` fields are authoritative.

`http-load` launches 10,000 simultaneous GETs and then 10,000 simultaneous valid POSTs from a separate, unconstrained client container. Connection-limit resets are retried for a bounded period. It requires every response to be correct, every returned scan ID to be unique, and exactly 10,001 persisted jobs and `Queued` audit events including the seed. No Git/Trivy scan runs during this workload because the app uses an unavailable server pool; this isolates HTTP, queueing, and persistence memory from scanner memory.

The fixture command generates and parses a 525 MiB report using Node 24 directly, then removes the fixture and verifies temporary database cleanup. `local` and `server` each submit two real OWASP NodeGoat scans, require immediate `Queued` responses, poll to `Finished`, reject non-CRITICAL findings, and verify one active pipeline and one managed Git/Trivy subprocess. Git's internal helper processes are counted separately. `failures` verifies `SCAN_FAILED` with a deliberately failing Trivy executable, `CLONE_SIZE_EXCEEDED` with a real clone capped at 1 MiB, and `WORKSPACE_PREPARATION_FAILED` with a profiled writable 1 MiB `/workspace` tmpfs. The process monitor records both sampled RSS and Trivy's Linux `VmHWM` high-water RSS.

`large-scan` submits one real VS Code scan by default; set `LARGE_REPOSITORY_URL` to another accepted GitHub repository. It is intentionally not part of `all` because a functional `Finished` result can still have a failing resource verdict:

```sh
bash verification/scripts/memory/verify-wsl.sh large-scan
```

`large-repository` defaults to a real shallow `torvalds/linux` scan and requires at least 1 GiB of observed clone data. It explicitly sets `CLONE_MAX_BYTES=4294967296` (4 GiB) for this workload rather than changing the production default or the 200,000,000-byte/no-swap memory limit. The API client reads bounded cursor pages without retaining all findings. `LARGE_REPOSITORY_URL`, `MIN_CLONE_BYTES`, and `CLONE_MAX_BYTES` can select another workload; the harness rejects malformed limits and requires the byte cap to be at least twice the minimum:

```sh
bash verification/scripts/memory/verify-wsl.sh large-repository
```

Both large-repository commands remain outside `all` and require functional correctness, cleanup, non-OOM termination, and an acceptable whole-container peak.

Latest 2026-12-05 large-repository evidence uses the 48 MiB Node old-space cap, constrained Go runtime, and production low-memory Git configuration documented above:

| Workload | Functional result | Whole-container resource result |
| --- | --- | --- |
| `node:sqlite` + Trivy filesystem cache | Full ~2.02 GB Linux clone; Trivy/report completed; `Finished`; cleanup; **no OOM** | **Failed strict peak**: best 200,597,504 bytes; 598,016 bytes over the effective limit |
| Full Linux pipeline with restrictive Git and final-only walking | **2,019,042,055-byte clone completed**, then **OOM during Trivy** | **Failed**: 201,859,072-byte peak; 1,859,584 bytes over the effective limit |
| Same final-only pipeline with experimental Go32/GOGC10/GOMAXPROCS1 | Clone completed, then **OOM during Trivy**; override not adopted | **Failed**: 201,781,248-byte peak; 1,781,760 bytes over the effective limit |
| Full Linux pipeline with production restrictive Git | **OOM-killed during clone**; incomplete 696,880,075-byte observed clone | **Failed**: 201,777,152-byte peak; 1,777,664 bytes over the effective limit |
| One real VS Code scan | 5 CRITICAL; `Finished`; cleanup; not OOM-killed | **Failed**: 200,413,184-byte peak; 413,696 bytes over the effective limit |
| One real shallow Linux scan | **OOM-killed during clone**; incomplete 699,278,327-byte observed clone | **Failed**: 201,519,104-byte peak; 1,519,616 bytes over the effective limit |
| Linux split-checkout experiment | No-checkout clone completed, then separate checkout was **OOM-killed with exit 137**; incomplete 691,581,810-byte observed clone | **Failed**: 202,080,256-byte peak; 2,080,768 bytes over the effective limit |
| Linux split checkout + `checkout.workers=1` | **Node API OOM-killed during clone/checkout** before completion facts; 861,293,885 residual apparent bytes | **Failed**: 203,083,776-byte peak; 3,084,288 bytes over the effective limit |

Node 40/44 MiB, Go16/32, `.git` skipping, two-stage SBOM scanning, and parent `memory.high` experiments did not produce a strict pass and were not adopted as defaults. A continuous `vmtouch` eviction experiment became unhealthy from I/O/CPU thrashing and was stopped. The best no-OOM result is retained under `tmp/memory-evidence/linux-node-sqlite-fs-cache-20261206/`; it is still a strict failure, not acceptance evidence.

An earlier same-day VS Code run without the Go runtime policy was OOM-killed during Trivy. The final policy prevented that particular OOM and reduced the Linux run's maximum sampled Git RSS from 134,447,104 to 74,727,424 bytes, but neither result passes the strict peak check and the Linux clone did not reach the required 1 GiB. Evidence is retained under `tmp/memory-evidence/final-20261205/`, `vscode-final-git-lowmem-20261205/`, `linux-git-lowmem-20261205/`, `linux-split-checkout-20261205/`, `linux-split-single-worker-20261205/`, `linux-restrictive-production-20261206/`, `linux-final-walk-only-20261206/`, and `linux-final-walk-go32-20261206/`. The diagnostic `gitMemoryMitigation` flag records only optional wrapper-added settings; it does not disable the production cloner's built-in low-memory arguments.

A verification-only Trivy `--cache-backend fs` run retained the preloaded DB but exceeded the 15-minute scanner deadline and produced no successful scan, so it was not adopted. The experiment also exposed and led to removal of an invalid `process.getpgid` call; detached POSIX process-group termination now passes unit tests and `verification/scripts/memory/process-group-smoke.mjs`, which verifies a real shell and child are both gone after timeout. Filesystem-cache evidence under `tmp/memory-evidence/linux-final-walk-fs-cache-20261206/` is a slow, failed experiment—not memory-compliance evidence.

For a manually managed server-mode run:

```sh
docker compose --profile server up -d trivy-server
TRIVY_MODE=server TRIVY_SERVERS=http://trivy-server:4954 docker compose up -d app
```

The `trivy-server` container is outside the application's memory limit. Only the application, Git, Trivy client, and verification helpers are included in the application's peak; server memory is neither included nor claimed.

### Historical HTTP-load evidence at 256 MB

On 2026-12-03, the 1,024-connection/16-read/100-submission-batch configuration completed 10,000 GETs in 10,162 ms and 10,000 POSTs in 38,730 ms. Every response was correct, all POST IDs were unique, and the database contained exactly 10,001 jobs and 10,001 `Queued` events including the seed. The app remained healthy and non-OOM. Whole-container peak was **110,522,368 bytes**, leaving **145,477,632 bytes** headroom under the **historical 256,000,000-byte limit**. See `tmp/memory-evidence/http-load.json`; this is HTTP/persistence evidence, not scanner evidence or a run under the active 200,000,000-byte limit.

### Trivy and total-process memory — high risk

Streaming the JSON report bounds the Node parser; it does **not** bound Trivy's own Go process, Git, Node 24 `node:sqlite`/SQLite, or filesystem page cache. These processes share the same cgroup. A large repository can therefore exceed the pod budget or be OOM-killed even when report parsing is correct. `SCAN_WORKERS=1`, the shallow clone, and the clone byte cap reduce exposure but do not provide a per-process Trivy memory limit or a hard filesystem quota.

A historical 2026-12-03 acceptance run passed at **256,000,000 bytes/no swap**:

| Real API workload | Functional result | Maximum observed Trivy `VmHWM` | Whole-container peak | Headroom at 256 MB |
| --- | --- | ---: | ---: | ---: |
| Two local NodeGoat scans | 12 CRITICAL each; Finished; cleanup | 121,352,192 bytes | 127,037,440 bytes | 128,962,560 bytes |
| Two server-mode NodeGoat scans | 12 CRITICAL each; Finished; cleanup | 116,789,248 bytes | 127,516,672 bytes | 128,483,328 bytes |

These observed peaks are below 200,000,000 bytes, but the 256 MB run is not presented as a 200 MB acceptance run. Historical measurements earlier on 2026-12-03 used the previous 200,000,000-byte/no-swap configuration, Trivy 0.77.0, Node 24.14.1, and Git 2.39.5. VS Code HEAD resolved immediately after that run was `9e8d4d5e7d2b868b246a161c90e9b9241496b018`.

| Real API workload | Functional result | Maximum observed Trivy `VmHWM` | Whole-container peak | Headroom | Acceptance |
| --- | --- | ---: | ---: | ---: | --- |
| Two local NodeGoat scans | 12 CRITICAL each; Finished; cleanup | 77,045,760 bytes | 200,024,064 bytes | -24,576 bytes | `limit_exceeded` |
| One local VS Code scan | 5 CRITICAL; Finished; cleanup | 71,585,792 bytes | 200,937,472 bytes | -937,984 bytes | `limit_exceeded` |
| Two server-mode NodeGoat scans | 12 CRITICAL each; Finished; cleanup | 116,551,680 bytes | 200,110,080 bytes | -110,592 bytes | `limit_exceeded` |

The VS Code run also observed Git RSS at 70,578,176 bytes and service RSS at 121,978,880 bytes. These are maxima from different samples and must not be summed as a simultaneous total. `VmHWM` is a per-process high-water mark; cgroup peak includes all processes and page cache. None of these runs was OOM-killed and all exited zero at the workload level, but **all failed the previous limit's strict whole-container peak check**. A `Finished` scan is therefore not memory-compliance evidence.

The current **200,000,000-byte** setting is still unproven for arbitrary or large repositories. For production, measure each representative workload, budget for Git and Trivy peaks as well as Node, keep workers at one until concurrency is measured, and increase the pod limit or move scanning to appropriately sized isolated workers. Server mode moves vulnerability matching to an external Trivy server, but the local Trivy client, clone, and report remain in this pod. Very large files, file counts, JSON tokens, and concurrent scans can still exceed the budget.

### Earlier measured evidence

Measured on 2026-12-02 with Docker Server 29.7.2, Compose 5.5.0, Node 24.14.1, Git 2.39.5, Prisma 6.19.0, and Trivy 0.77.0. The NodeGoat HEAD was `c5cb68a7084e4ae7dcc60e6a98768720a81841e8`; each API workload returned 12 CRITICAL findings per scan. The image contained vulnerability DB 2 updated at `2026-12-02T19:16:36Z` and Java DB 1 updated at `2026-12-02T01:00:23Z`.

| Workload | Correctness | Whole-container peak | Headroom from 199,999,488 bytes |
| --- | --- | ---: | ---: |
| 525 MiB fixture (550,505,078 bytes; 16,421 findings) | 16,421 parsed = 16,421 persisted; Finished; cleanup | 199,999,488 bytes | 0 bytes |
| Two local NodeGoat scans | 12 CRITICAL each; cleanup; one active pipeline | 126,439,424 bytes | 73,560,064 bytes |
| Two server-mode NodeGoat scans | 12 CRITICAL each; cleanup; one active pipeline | 152,289,280 bytes | 47,710,208 bytes |
| Deliberate over-limit allocation | OOM-killed; rejected | exit 137 | not applicable |

The fixture peak includes filesystem page cache: after generation, the measured cgroup contained 757,760 anonymous bytes and 164,589,568 file-cache bytes. Its zero headroom is therefore not substituted with a final-RSS claim. The local baseline before database preloading peaked at 204,611,584 bytes and failed; the preloaded configuration passed in that historical run as shown above. A 32 MiB V8 cap was also rejected because Prisma migrations exhausted its heap.

These are reproducible results for the stated historical workloads and configuration, not a guarantee for arbitrary repositories or pathological JSON tokens. The later real-scan results above supersede any assumption that the same configuration always passes. The separate 150 MiB self-test below constrains V8 old space only; it is not total-memory compliance evidence. Rerun and refresh these tables after material runtime, scanner, worker, or report-processing changes.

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

The submission backlog holds at most `API_MAX_PENDING_SUBMISSIONS` requests, including both requests waiting for a batch and batches currently persisting. The durable queue is separately capped by `API_MAX_QUEUED_JOBS`; capacity is checked and reserved inside each serialized job-creation transaction. Excess requests are not queued and return HTTP 503 with `Retry-After: 1` and `{"error":"scan submission backlog is full"}`. Pending-request capacity is released after each accepted submission succeeds or fails, even if its client disconnects while persistence is in progress; durable capacity becomes available when a worker claims a queued job.

Poll the result:

```sh
curl http://localhost:3000/api/scan/<uuid>
```

The status is exactly one of `Queued`, `Scanning`, `Finished`, or `Failed`. Failed results include a stable `errorCode` and human-readable `error`, for example:

```json
{"scanId":"<uuid>","status":"Failed","errorCode":"CLONE_TIMEOUT","error":"repository clone timed out after 300000 ms"}
```

The failure codes are `CLONE_TIMEOUT`, `CLONE_SIZE_EXCEEDED`, `CLONE_FAILED`, `SCAN_TIMEOUT`, `SCAN_FAILED`, `REPORT_PROCESSING_FAILED`, `DISK_FULL`, `WORKSPACE_PREPARATION_FAILED`, `WORKSPACE_CLEANUP_FAILED`, `SCAN_ABORTED`, and `SERVICE_RESTARTED`. Non-failed results omit both failure fields. Finished results include `criticalVulnerabilities`; every finding has `VulnerabilityID`, `PkgName`, `InstalledVersion`, `FixedVersion`, `Title`, and `Severity`.

Without query parameters, the status endpoint preserves its complete streamed response. To retrieve one bounded finished-finding page instead, supply `limit` (1–500, default 500), `cursor` (a previous page's `nextCursor`), or both:

```sh
curl 'http://localhost:3000/api/scan/<uuid>?limit=200'
curl 'http://localhost:3000/api/scan/<uuid>?limit=200&cursor=<nextCursor>'
```

A paged `Finished` response has the same `scanId`, `status`, and `criticalVulnerabilities` fields, plus `nextCursor` when another page is available. Invalid pagination values return HTTP 400. This additive extension goes beyond the original brief; existing clients that omit both parameters are unchanged.

### GraphQL

`POST /api/graphql` exposes the same asynchronous scan service through this schema. GraphQL execution is POST-only; `GET /api/graphql` is not registered.

```graphql
type Scan {
  id: ID!
  status: String!
  error: String
  errorCode: String
  criticalVulnerabilities: [Vulnerability!]
  nextCursor: String
}

type Vulnerability {
  VulnerabilityID: String!
  PkgName: String!
  InstalledVersion: String!
  FixedVersion: String
  Title: String
  Severity: String!
}

type Query {
  scan(id: ID!, limit: Int, cursor: String): Scan
}

type Mutation {
  submitScan(repositoryUrl: String!): Scan!
}
```

Submit a scan with a GraphQL mutation:

```sh
curl -X POST http://localhost:3000/api/graphql \
  -H 'content-type: application/json' \
  -d '{"query":"mutation($repositoryUrl: String!) { submitScan(repositoryUrl: $repositoryUrl) { id status } }","variables":{"repositoryUrl":"https://github.com/OWASP/NodeGoat"}}'
```

The mutation returns `Queued` immediately, using `id` rather than REST's `scanId`:

```json
{"data":{"submitScan":{"id":"<uuid>","status":"Queued"}}}
```

Query scan metadata and one finished-finding page:

```sh
curl -X POST http://localhost:3000/api/graphql \
  -H 'content-type: application/json' \
  -d '{"query":"query($id: ID!, $cursor: String) { scan(id: $id, limit: 200, cursor: $cursor) { id status error errorCode criticalVulnerabilities { VulnerabilityID PkgName InstalledVersion FixedVersion Title Severity } nextCursor } }","variables":{"id":"<uuid>"}}'
```

For the next page, set the `cursor` variable to the returned `nextCursor`. GraphQL finished results are always bounded: `limit` defaults to 500 and accepts 1–500, while `cursor` must be a positive safe-integer decimal string. A null `limit` or `cursor` is treated as omitted. A final page returns `nextCursor: null` when selected. Metadata-only selections do not read findings, including for `Finished` scans. `Queued`, `Scanning`, and `Failed` finding-page queries have `criticalVulnerabilities: null`; failed scans expose `error` and `errorCode` when available.

Each GraphQL operation may contain at most 10 root fields and one `submitScan` mutation. Finding-page selections across all `scan` fields and nested `criticalVulnerabilities` aliases share a budget of 500 findings per operation. Expanded response fields, including aliases and fragment selections, are limited to 4,096; each requested finding multiplies its selected vulnerability fields. A conservative pre-execution estimate limits each serialized response to 16 MiB, including alias multiplicity, the 1 MiB retained-finding-page contract, JSON string escaping, response keys, and syntax. A separate 16 MiB aggregate budget covers all in-flight GraphQL operations from execution through response serialization and socket `finish`/`close`; at most four requests wait, for at most five seconds, and excess work returns 503. Active responses time out after 30 seconds and are destroyed before their reservations release on socket closure. Documents may not exceed nesting depth 50, including fragment references. Requests exceeding these limits are rejected before execution.

Malformed documents, unknown fields, and invalid variables return standard GraphQL `errors` without executing the operation. Resolver errors use `extensions.code`: `BAD_USER_INPUT` for repository, ID, pagination, or operation-cost input, `NOT_FOUND` when `data.scan` is null for an unknown ID, and `INTERNAL_SERVER_ERROR` for sanitized unexpected failures. An overloaded `submitScan` mutation returns HTTP 503 with `Retry-After: 1`, `data: null`, and a `scan submission backlog is full` GraphQL error with `extensions.code: SERVICE_UNAVAILABLE`. When `API_TOKEN` is configured, add `Authorization: Bearer <API_TOKEN>` to GraphQL requests just as for REST and readiness requests.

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
| `API_CONCURRENCY` | `16` | Concurrent metadata/finding database reads, from 1 to 1,024. |
| `API_MAX_PENDING_SUBMISSIONS` | `1024` | Maximum occupied submission-backlog slots, including waiting and persisting requests, from 1 to 1,000,000. |
| `API_MAX_QUEUED_JOBS` | `100000` | Maximum durable `Queued` jobs, checked transactionally during submission, from 1 to 1,000,000. |
| `CLONE_TIMEOUT_MS` | `300000` | Clone deadline in milliseconds, from 1,000 to 86,400,000. |
| `CLONE_MAX_BYTES` | `1073741824` | Maximum observed clone size in bytes (1 GiB), from 1 MiB to 1 TiB; includes `.git`. |
| `CLONE_MAX_ENTRIES` | `1000000` | Maximum directory entries visited by clone size checks, including files, directories, and links; configurable from 1 to 100,000,000. Safe production values must be measured per repository class. |
| `TRIVY_TIMEOUT_MS` | `900000` | Local/server scanner deadline in milliseconds, from 1,000 to 86,400,000. Acceptance experiments can extend this without changing memory requirements. |
| `SHUTDOWN_TIMEOUT_MS` | `30000` | End-to-end graceful-shutdown deadline in milliseconds, from 1 to 600,000. The process exits with code 1 if cooperative draining stalls beyond this deadline. |
| `REPORT_MAX_VULNERABILITY_BYTES` | `1048576` | Maximum raw JSON bytes per vulnerability (1 MiB), from 1 byte to 1 GiB; enforced before parsing. |
| `REPOSITORY_URL_PATTERNS` | `https://github.com/*/*` | Comma-separated HTTPS host/path allowlist patterns for submitted repositories. |
| `TRIVY_MODE` | `local` | `local` or `server`. |
| `TRIVY_SERVERS` | empty | Comma-separated HTTP(S) Trivy server URLs; required in server mode. |
| `TRIVY_TOKEN` | unset | Token passed to the Trivy client through its environment, never through command-line arguments. |
| `LOG_LEVEL` | `info` | Pino level: `fatal`, `error`, `warn`, `info`, `debug`, `trace`, or `silent`. |
| `CODE_GUARDIAN_DATABASE_URL` | `file:./data/code-guardian.db` | SQLite file used by both Prisma migrations and the application; relative paths resolve from the application package directory. |

Repository URL patterns must be absolute HTTPS URLs with exact hosts; optional ports are supported. A `*` occupies a complete path segment and matches exactly one non-empty segment, while other segments match literally and case-sensitively. One trailing slash is optional. For example, `https://github.com/*` accepts `https://github.com/OWASP` but not a repository below it, while `https://git.example.com/team/*` accepts only repositories directly below `team`. Multiple patterns allow different hosts or path shapes, such as `REPOSITORY_URL_PATTERNS='https://github.com/*/*,https://git.example.com/*'`. Host wildcards, partial-segment wildcards, IP-literal hosts, credentials, queries, and fragments are rejected. Submitted URLs must still satisfy the 2,048-character API limit.

Invalid configuration stops startup with a descriptive error. Logs are structured JSON on stdout and include `scanId` for scan work.

## Processing and architecture

- `app/src/domain/`: job and finding types, configurable repository acceptance, and CRITICAL validation/filtering policy.
- `app/src/service/`: transport-independent submission, query, lifecycle, readiness, and report-processing use cases.
- `app/src/service/ports/`: tool-independent APIs for jobs, findings, audit, transactions, scanning, availability, cloning, workspaces, report reading, web lifecycle, logging, and ID generation.
- `app/src/worker/`: bounded generic worker pool and pipeline orchestration using service contracts.
- `app/src/controller/`: Fastify routes, HTTP validation/authentication, probes, response streaming, and the `WebServer` implementation.
- `app/src/infrastructure/`: Node 24 `node:sqlite`/SQLite, Trivy, Git, Node filesystem/subprocess, `stream-json`, and Pino adapters.
- `app/src/config/`: validated environment configuration.
- `app/src/index.ts`: the composition root that selects and wires concrete implementations.

Domain and service code do not import transport or infrastructure implementations. Job metadata, findings, and audit have separate APIs; state changes and their audit events commit in one `node:sqlite` transaction through `ScanUnitOfWork`. Worker scheduling depends on `ScannerAvailability`, not the Trivy server pool.

The HTTP server accepts at most 1,024 simultaneous connections and listens with a 10,000-entry backlog. `API_CONCURRENCY` bounds status and finding-page reads. `API_MAX_PENDING_SUBMISSIONS` bounds the submission backlog across both requests waiting for a batch and batches currently persisting; `API_MAX_QUEUED_JOBS` independently bounds durable queued work and is enforced inside the job-creation transaction. Excess submissions fail immediately instead of joining an unbounded queue. Submissions are serialized in transactions containing at most 100 jobs and their audit events, and each pending-request slot is released only after its persistence attempt settles, including when the client disconnects. At the connection limit, Node resets excess connections, so burst clients need bounded retry logic. These bounds protect memory and durable storage without running clone/scan work in request handlers.

Before recovering jobs or starting workers, startup removes every orphaned entry under the application-owned `os.tmpdir()/code-guardian/` root and logs the removal count. A sweep failure stops startup. This relies on the documented single-instance deployment; never run a second active instance against the same workspace root.

Each job uses `os.tmpdir()/code-guardian/<scanId>/`. The pipeline checks free disk space before cloning, uses a shallow non-interactive Git clone, gives Trivy a configurable 15-minute-default timeout, and removes the whole workspace in `finally` on success or failure. Clone and scanner commands use argument arrays with no shell. `CLONE_TIMEOUT_MS` configures the clone deadline.

`CLONE_MAX_BYTES` and `CLONE_MAX_ENTRIES` are enforced by one fresh final directory walk after Git completes and before Trivy starts. There is deliberately no recursive polling during Git, avoiding competition between a growing checkout and Node filesystem allocations. The clone-wide deadline covers both Git and the final walk. Traversal is abortable between filesystem operations, stops waiting on stalled operations at abort/deadline, consumes late outcomes, and closes late-opened directories best-effort; Node cannot cancel an already-issued OS `opendir`/`lstat` syscall. The walk accepts at most the configured entry count and retains at most 1,024 queued directory paths, rejecting traversal excess with `CLONE_FAILED`. Oversize clones fail with `CLONE_SIZE_EXCEEDED`; the walk counts logical file bytes, including `.git`, and returns as soon as the cap is exceeded. Without active polling, oversized data may be fully written before detection, and logical bytes are not allocated disk blocks. Use an externally enforced workspace filesystem quota when a hard instantaneous disk ceiling is required.

The report reader composes `stream-json`'s parser, `pick` with an exact `Results.<index>.Vulnerabilities.<index>` path filter, and `streamValues`. Before the parser can materialize data, a streaming transform enforces `REPORT_MAX_VULNERABILITY_BYTES` against each raw JSON string, key, and number, as well as each individual `Results.<index>.Vulnerabilities.<index>` value, including nested containers and syntax. The parser's own packed-value limit is also set to the same ceiling as defense in depth. These are scalar and per-vulnerability limits, not a whole-report limit; an oversized value is never emitted and fails the scan with `REPORT_PROCESSING_FAILED`. Node's stream pipeline supplies backpressure and cleans up on malformed input or early consumer exit. The application report service performs domain filtering for `Severity === "CRITICAL"` and writes batches capped at 500 findings and 1 MiB of retained data. Malformed CRITICAL records are skipped rather than failing the job; the `report parsing completed` log includes `skippedMalformedCritical` alongside `stored`. Invalid JSON and reader/storage failures still fail the scan. The pipeline never calls `fs.readFile` or `JSON.parse` on report content.

Status polls read only job metadata. Unparameterized finished responses retrieve findings in stable cursor pages capped at 500 records and 1 MiB of retained data, then stream the existing full `criticalVulnerabilities` JSON array incrementally without creating an all-findings array in the service or Fastify. Requests with `limit` or `cursor` return one bounded array page instead. Reaching either page budget produces a continuation cursor without skipping or duplicating findings. A storage failure after full-response streaming starts aborts the response; clients must reject truncated JSON rather than accepting partial findings.

The `jobs` table is the durable queue. Startup marks stale `Scanning` jobs `Failed` with `service restarted`; unfinished `Queued` jobs remain claimable. Every state transition is appended to `job_events`. SIGTERM and SIGINT immediately close submission admission and new queue claims, begin Fastify listener shutdown, abort active clone/scanner/report processing and response iteration, and preserve queued jobs. Worker, HTTP, and admitted-submission drains run concurrently before database disconnect. `SHUTDOWN_TIMEOUT_MS` bounds the entire shutdown; at the deadline the service force-closes remaining HTTP connections, starts database disconnect, and calls `process.exit(1)` so stalled streams, SQLite work, response streams, or cleanup cannot hang termination. Set the orchestrator stop grace period (including Docker Compose `stop_grace_period`) greater than this timeout plus a scheduling margin. On Windows, operating-system process termination does not deliver Node signal handlers in the same way as Unix; use the service manager's graceful-stop integration when deploying there.

## Worker sizing

The default of two workers bounds concurrent Git/Trivy processes and parser batches. Stream parsing keeps the Node heap small, but total pod memory also includes Node, Node 24 `node:sqlite`/SQLite, Git, and Trivy client processes. Keep Trivy servers outside the constrained application pod. Raise `SCAN_WORKERS` only after measuring RSS and external-process memory under representative load; a large value can exceed a 200 MB pod even when the parser remains streaming.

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

## Benchmark corpus and profiles

The operational benchmark harness is a self-contained package under `bench/`, with its own lockfile, Prisma client, migrations, tests, and `bench/data/code-guardian-benchmark.db` database separate from the durable scan-job queue. Install it and apply only the benchmark migrations before the first run; installation generates the benchmark Prisma client:

```sh
cd bench
npm ci
npm run benchmark:deploy
npm run bench -- corpus --cases 2000 --seed 1 --corpus-version v1
```

Run all local benchmark npm commands from `bench/`, not `app/`. `npm run benchmark:generate` remains available when regenerating the client without reinstalling.

The corpus command reports **2,000 cases** and per-category totals. Corpus `v1` covers valid OWASP NodeGoat URLs, syntactically valid nonexistent GitHub repositories, unsupported hosts and schemes, credentials, query/fragment and traversal forms, malformed URLs and JSON, non-URLs, missing/wrong-typed fields, and inert file/path/shell-injection strings. Identical version, seed, and count values reproduce IDs, bodies, categories, and expectations. Injection-like values are generated data only: the harness never executes them or resolves them as paths.

Use an explicit profile and bounded settings:

```sh
npm run bench -- --profile validation --cases 2000 --concurrency 4
npm run bench -- --profile mixed --cases 2000 --seed 1 --real-scans 4
npm run bench -- --profile real-scan --cases 2 --real-scans 2 --duration 15m
npm run bench -- --profile load --requests 100000 --concurrency 20 --rate 100 --max-duration 30m
npm run bench -- --profile soak --duration 8h --real-scans 1 --max-db-size 1GiB
```

`validation` and the default `load` profile use only non-job-creating inputs. `mixed` and `real-scan` consume the independent `--real-scans` allowance; accepted cases above it are persisted as `skipped-real-scan-limit`, not submitted or counted as scans. A load run can create jobs only when `--real-scans` is explicitly positive. Concurrency, scan polling concurrency, request/scan deadlines, run duration, and database size all have finite bounds. Non-loopback targets other than the Compose `app` host require `BENCHMARK_TARGET_ALLOWLIST`.

**Validation HTTP load is not Git/Trivy throughput.** It measures rejection and HTTP handling without cloning or scanning. Only terminal `real-scan` cases with recorded resource evidence describe scanner behavior.

### Independent container runtime

Start the application first and wait for `/ready`. Build and run the benchmark through its separate Compose file/project; it contains no application service and never starts, recreates, or stops the target:

```sh
docker compose up -d app
docker compose -f docker-compose.benchmark.yml build
docker compose -f docker-compose.benchmark.yml run --rm benchmark --profile validation --cases 10
docker compose -f docker-compose.benchmark.yml run --rm benchmark report --run <candidate-id>
docker compose -f docker-compose.benchmark.yml run --rm benchmark resume --run <interrupted-id>
```

The default target is `http://app:3000` over the external network named `code-guardian`. If `APP_NETWORK` is customized, set the same value when starting the application and running the benchmark. For a remote existing target, override the URL and explicit allowlist instead:

```sh
BENCHMARK_TARGET=http://scanner.example:3000 \
BENCHMARK_TARGET_ALLOWLIST=scanner.example:3000 \
docker compose -f docker-compose.benchmark.yml run --rm benchmark --profile validation --cases 100
```

The external network must already exist and the target must be reachable; an unavailable target is recorded as a failure without any application repair or lifecycle action. The benchmark image has no Git or Trivy, and its container has no application-data mount.

Benchmark history is stored only in `code-guardian-benchmark_benchmark-data` at `/bench/data`. It survives container replacement and ordinary `docker compose -f docker-compose.benchmark.yml down`. Remove only benchmark containers/networks with:

```sh
docker compose -f docker-compose.benchmark.yml down --remove-orphans
```

To discard benchmark history deliberately, use `docker compose -f docker-compose.benchmark.yml down --volumes`; this affects only benchmark-project resources and does not delete application volumes or `code-guardian.db`.

For a one-time migration of old benchmark history, stop every old benchmark writer and leave the application database untouched. Copy only the old benchmark database and any live SQLite sidecars from a read-only old-volume mount, then restore UID 1000 ownership in the new benchmark volume:

```sh
docker run --rm --user root \
  -v code-guardian_app-data:/old:ro \
  -v code-guardian-benchmark_benchmark-data:/new \
  --entrypoint bash code-guardian-benchmark:node24.14.1 -c '
    for suffix in "" "-wal" "-shm"; do
      if [ -f "/old/code-guardian-benchmark.db${suffix}" ]; then
        cp "/old/code-guardian-benchmark.db${suffix}" /new/
      fi
    done
    chown -R 1000:1000 /new
  '
```

Verify report/resume behavior before using the migrated history. This optional copy neither modifies nor removes the old files and is not part of normal benchmark execution or cleanup.

### WSL Compose execution

From the documented WSL Ubuntu checkout, start the application independently and wait for `/ready`. The wrapper requires that existing target; its application Compose array is limited to identity/readiness/exec observations, while a separate benchmark Compose array builds and runs the generator:

```sh
cd /path/to/code-guardian
docker compose up -d app
bash bench/scripts/benchmark/verify-wsl.sh smoke
bash bench/scripts/benchmark/verify-wsl.sh run --profile mixed --cases 2000 --seed 1 --real-scans 2 --max-duration 30m --max-db-size 200MiB
bash bench/scripts/benchmark/verify-wsl.sh run --profile real-scan --cases 2 --real-scans 2 --max-duration 30m --max-db-size 64MiB
bash bench/scripts/benchmark/verify-wsl.sh run --profile load --requests 100000 --concurrency 20 --rate 100 --max-duration 30m --max-db-size 512MiB
bash bench/scripts/benchmark/verify-wsl.sh run --profile soak --duration 8h --cases 2000 --real-scans 1 --max-db-size 1GiB
```

For another checkout, change only the mounted path. `smoke` runs ten validation cases. `run` accepts the normal benchmark CLI arguments; real GitHub scans are explicit and capped. The eight-hour command is the documented unattended soak profile, but routine verification uses long-cycle fake-clock tests plus a short real duration-bounded run.

The wrapper extracts the self-contained compiled sampler from the benchmark image, streams its code to `docker compose exec` stdin, and writes JSONL to the host evidence directory through stdout. That directory is mounted read-only at `/evidence` in the benchmark container. After the generator exits, the wrapper stops only the sampler exec process, drains complete JSONL records, and regenerates `report.json` before evaluating the final memory verdict. Drain/import or final-report failures fail the run. The wrapper saves `output.json`, `drain.json`, `report.json`, `benchmark.db`, `samples.jsonl`, and Docker/OOM/workspace evidence under `tmp/benchmark-evidence/<unique-run>/`. No sampler files or benchmark database are written to application storage, and `/var/run/docker.sock` is never mounted.

Cleanup removes only benchmark-project containers and preserves `benchmark-data` by default. It refuses benchmark/application project-name collisions and verifies benchmark Compose ownership labels before any `down --remove-orphans`. Application container identity and database fingerprints are checked around every cleanup path. To use a durable project explicitly:

```sh
BENCHMARK_COMPOSE_PROJECT=code-guardian-benchmark bash bench/scripts/benchmark/verify-wsl.sh attached --profile validation --cases 100 --max-duration 5m
```

Every wrapper run is labelled `attached-container`: the application existed beforehand, so its cgroup lifetime peak may include earlier work and is not independent fresh-application evidence. Use the application memory acceptance harness for fresh-container measurements. For a resumable run, select its benchmark project and set `BENCHMARK_KEEP_CONTAINERS=true` on the initial invocation, interrupt it, then use the printed project and run IDs:

```sh
BENCHMARK_KEEP_CONTAINERS=true BENCHMARK_COMPOSE_PROJECT=<benchmark-owned-project> bash bench/scripts/benchmark/verify-wsl.sh run --profile validation --cases 2000
BENCHMARK_COMPOSE_PROJECT=<benchmark-owned-project> bash bench/scripts/benchmark/verify-wsl.sh attached resume --run <interrupted-id>
BENCHMARK_COMPOSE_PROJECT=<benchmark-owned-project> bash bench/scripts/benchmark/verify-wsl.sh cleanup
```

Use `cleanup` only with a benchmark-owned project. Adding `BENCHMARK_DELETE_VOLUMES=true` deliberately deletes that project's benchmark volume only. `missing-accounting` exercises the inconclusive verdict. `target-failure` uses the unreachable `http://127.0.0.1:1` target and returns the expected nonzero workload status without killing, restarting, or repairing the application; it is not a passing workload.

Measured on 2026-12-03, mixed run `53167af5-025f-45f5-b2c5-0ffc68e25c57` completed with 2,000 requested = 1,735 executed + 265 real-scan-limit skips, 2,000 correct outcomes, zero unexpected failures, two jobs (one Finished and one expected CLONE_FAILED), and empty `/tmp/code-guardian`. The retained run under `tmp/benchmark-evidence/benchmark-20261203102541-5143/` is authoritative: kernel peak was 144,568,320 bytes, effective limit 199,999,488 bytes, headroom 55,431,168 bytes, and Docker reported healthy/non-OOM.

Load run `b9ddeaf1-a2df-4b76-9266-7f6e24d8e090` completed 100,000/100,000 non-job requests in 122,559 ms (815.934 requests/second), with 100,000 durable HTTP 400 rows, no scan IDs, zero skips/failures/jobs, and 126 resource samples. Kernel peak was 112,795,648 bytes with 87,203,840 bytes headroom; the target remained healthy and workspaces were empty. Evidence is retained under `tmp/benchmark-evidence/benchmark-20261203102803-6843/`.

### Benchmark results, comparison, and retention

Print a human summary, compare two retained runs, or export the same evidence as redacted JSON:

```sh
npm run bench:report -- --run <candidate-id>
npm run bench:report -- --run <candidate-id> --json > tmp/benchmark-run.json
npm run bench:compare -- --baseline <baseline-id> --candidate <candidate-id>
npm run bench:compare -- --baseline <baseline-id> --candidate <candidate-id> --max-latency 500ms --max-error-rate 0.01 --min-throughput 20
npm run bench:resume -- --run <interrupted-fixed-count-id>
```

Reports include run/config/code/image/runtime identity; requested, executed, skipped, correct, expected-failure, and unexpected-failure counts; job creation; category and terminal outcome counts; HTTP status, stable scan error-code, failure-class, and skip-reason distributions; active duration, throughput, database bytes, and soak cycle summaries. Comparisons show correctness, category, throughput, approximate latency, memory, and failure-rate deltas with units. Comparison is informational without an explicitly declared budget; `--max-latency`, `--max-error-rate`, or `--min-throughput` violations produce a nonzero exit. Reports and comparisons never modify historical runs. JSON export redacts bearer tokens, credentials, passwords, and similarly sensitive configuration values.

Failure classes are `product-defect`, `infrastructure-error`, `timeout-request`, `timeout-scan`, and `harness-error`. Expected HTTP 400 rejections and nonexistent-repository `CLONE_FAILED` outcomes are correct, not product failures. `skipped-real-scan-limit` is an intentional safety skip; `interrupted-in-flight` records work stopped by interruption. Run states are `Running`, `Completed`, `CompletedWithFailures`, `Interrupted`, `Failed`, and `Inconclusive`. Only an `Interrupted` fixed-count run can be resumed; it uses its original immutable seed and configuration and skips durable case IDs. Soak deadlines end normally instead of being resumed as fixed-count work.

Latency count, minimum, maximum, and mean are exact. The bounded 64-bucket base-2 histogram reports p50/p95/p99 using bucket upper bounds; these percentiles are **approximate**, and the report includes the method and bucket boundaries. Per-case SQLite rows retain exact evidence without keeping all cases or latencies in runner memory.

Memory fields distinguish sampled service/Git/Trivy RSS and cgroup-current maxima from the cgroup v2 `memory.peak` or v1 `memory.max_usage_in_bytes` kernel lifetime peak. `effectiveLimitBytes` and `headroomBytes` refer to that kernel peak. Fresh-container, attached-container, and process-only scopes are not silently interchangeable; comparisons label differing container/scope evidence. Missing accounting or sampler failure makes the memory verdict `inconclusive`; no memory-compliance claim is made. A kernel peak above the effective limit produces `limit-exceeded`, a failed workload exit, and an explicit caveat. The sampler's own overhead belongs to the application container scope.

The local benchmark database grows with cases and samples. Set `--max-db-size`, export needed evidence, and remove only `bench/data/code-guardian-benchmark.db` (plus its SQLite `-wal`/`-shm` files) after stopping local benchmark processes to discard all local benchmark history. Never delete `code-guardian.db` as benchmark cleanup. Scan workspaces remain governed by the production pipeline's success/failure cleanup; benchmark case details say `not-observable` when the public API cannot prove filesystem cleanup.

Before migrations or run creation, the harness checks free space for the remaining bytes up to `--max-db-size` (or `BENCHMARK_MAX_DATABASE_BYTES` for the migration wrapper). The WSL launcher independently requires `BENCHMARK_MINIMUM_FREE_BYTES` (default 1 GiB) before creating evidence or containers. Low space returns a diagnostic `storage-limit`/preflight failure instead of an unhandled write crash; SQLite `ENOSPC`/`SQLITE_FULL` during execution also stops new work through the transactional storage-limit path.

Troubleshooting:

- `CompletedWithFailures`: inspect failure classes and per-case rows before comparing performance; external GitHub/DNS failures are infrastructure evidence, not scanner throughput.
- `timeout-scan`: increase the finite `--scan-timeout` only for expected scanner duration; do not retry real scans aggressively.
- `Interrupted` after a disk stop: export/delete old benchmark data or raise a deliberate storage ceiling before resume.
- `inconclusive` memory: verify host `samples.jsonl`, its complete-line drain output, the read-only `/evidence` mount, and readable cgroup peak/current files rather than substituting final Node RSS.
- Target refused or OOM-killed: retain the failed summary and Docker exit/OOM evidence, restore the existing target explicitly, and start a new bounded run; the benchmark never repairs the application itself.

## Automated tests

Run the application routine suite, strict test type-checking, or per-file TypeScript source coverage from `app/` with:

```sh
cd verification
npm ci
npm test
npm run test:typecheck
npm run test:coverage
```

Run the independent benchmark suite and strict type-checking from `bench/` with:

```sh
cd bench
npm test
npm run test:typecheck
```

The verification `npm test` includes strict type-checking. The tests use Node.js built-in test support with the existing `tsx` and TypeScript tooling; no additional test dependency is required. The explicit `verification/test/index.ts` and `bench/test/index.ts` entry points are cross-platform, and each package's `tsconfig.test.json` checks its verification or benchmark tests without emitting test files. Application verification builds and imports the production application but remains physically outside `app/`; the production Docker build does not contain the verification package.

Unit and component tests use typed mocks or fakes only at external boundaries such as processes, clocks, network, persistence, and workspace ports. They also exercise the real streaming parser, Fastify injection, and disposable SQLite databases built with the committed migrations. Routine tests do not open network ports, invoke real Git or Trivy processes, or read or modify the configured application database. Temporary fixtures and workspaces are removed after each run.

The memory regression generates 10,001 mixed-severity findings across multiple results, including ignored payload and enough large retained CRITICAL fields to exceed the child's old-space allowance if batches were count-bounded only. A constrained child uses the production reader, processing service, and real Node 24 `node:sqlite`/SQLite finding store with `--max-old-space-size=64 --max-semi-space-size=1`. The parent requires exactly 2,501 CRITICAL findings, batches of at most 500 findings and 1 MiB, sampled heap usage of at most 48 MiB, and maximum RSS of at most 192 MiB. It reports the measured values and fails on incorrect counts, missing metrics, OOM, non-zero exit, or budget excess. A measuring decorator retains only counters and numeric measurements, never an expected-findings array; the migration-built temporary database is deleted afterward.

On 2026-12-06, the same routine regression with the Node 24 `node:sqlite` runtime reported **17.27 MiB sampled heap** and **93.44 MB maximum RSS**, versus roughly 28 MiB/130–140 MB in the preceding Prisma runs. This is a process-local comparison only; it does not establish a passing Git + Trivy + Node whole-container result.

This routine regression supplements rather than replaces the WSL whole-container acceptance checks. The 525 MiB fixture, real GitHub/Trivy scans, server pool, OOM negative control, low-disk behavior, and cgroup limits remain acceptance-only workloads; process-local memory budgets are not whole-container compliance evidence.

## 500 MiB memory self-test

Generate a deterministic Trivy-shaped report (525 MiB in this example), then run the built report-processing path from `verification/` with the assignment's 150 MiB old-space limit and the constrained runtime's 1 MiB semi-space setting:

```sh
cd verification
npm run generate-fixture -- tmp/trivy-fixture.json 525
npm run self-test -- tmp/trivy-fixture.json
```

The generator streams its output to disk. The self-test uses the production `StreamJsonReportReader` and `ReportProcessingService`, creates a Finished job with the stored findings, and compares parsed and persisted totals using `FindingStore.count()` rather than loading findings. It logs finding counts and `process.memoryUsage()`.

The self-test applies the committed migrations to a new temporary SQLite database and claims only its fixture job by ID. It does not open, recover, or modify the normal application database. The temporary database is deleted after both successful and failed checks, so its job cannot be inspected through the server afterward. The commands above require no additional database environment setup. A passing small fixture is not a substitute for this check.

To inspect dependency advisories and scan this repository itself:

```sh
npm --prefix app audit
trivy fs .
```

## Operational limits and future work

This deliverable is a single-instance service. SQLite write locking and its claim semantics are not intended for multiple replicas; use PostgreSQL with database row locking before scaling horizontally. Frontend TLS/authentication integration and per-scan container sandboxing are future work. The root Compose runtime already enforces whole-container memory limits as documented above. Finished REST responses use internal cursor pages for bounded memory, with optional public cursor pagination for clients that need bounded downloads; GraphQL finished responses always use bounded cursor pages. The optional frontend image serves compiled assets through unprivileged Nginx, while local development continues to use Vite. For additional production hardening, use a read-only root filesystem where supported and consider gVisor or seccomp for scanner isolation.
