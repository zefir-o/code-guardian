# Code Guardian Service

## Project overview

This directory contains the brief for a technical home assignment named **"Code Guardian"**. The requested product is a high-performance backend service that wraps the Trivy security scanner and processes very large security reports without exhausting memory.

The assignment's target repository is a GitHub fork of **OWASP NodeGoat**. The service must accept a GitHub repository URL, scan a clone of that repository with Trivy, and retain only vulnerabilities whose severity is `CRITICAL`. The design must remain viable in a constrained runtime such as a Kubernetes pod with 256 MB RAM and must handle Trivy JSON output of 500 MB or more.

**Main goals (in priority order):**

1. **Clean architecture (PRIMARY GOAL).** The codebase must demonstrate clear separation of concerns with well-defined layers (controller / service / worker), dependency direction pointing inward (controllers depend on services, services on domain abstractions, never the reverse), and no business logic leaking into transport or infrastructure code. Every reviewer must be able to see at a glance which layer owns which responsibility. When forced to choose between a shortcut and architectural clarity, choose clarity.
2. Memory efficiency under the streaming constraint (pass/fail for the assignment).
3. Robust error handling, type safety, and observability.

**Current implementation status:** the core backend is implemented in strict ESM TypeScript with Fastify, Node 24 `node:sqlite`/SQLite, Trivy local and server modes, a bounded worker pool, streaming CRITICAL-only report processing, durable job events, restart recovery, structured logging, graceful shutdown, and a 500 MiB+ fixture self-test. An optional React frontend provides validated API handling, bounded polling recovery, and cursor-paged result display. A separate operational benchmark harness provides seeded mixed-input, capped real-scan, load, soak, resume, resource-sampling, durable history, and reporting workflows without changing the production API. `README.md`, the npm lockfile, committed Prisma migrations, an application-local Dockerfile, root Compose runtime, WSL cgroup memory-verification harnesses, and a persistent unit/component/memory test suite are present.

The authoritative assignment details are in `docs/Backend - Gadi .pdf`.

## Current directory layout

- `app/`: self-contained npm application package and Docker build context; local npm commands run from this directory.
- `app/src/`: application code separated into `controller/`, `service/` (including `ports/`), `worker/`, `infrastructure/` (persistence, scanner, filesystem, Git, report, logging, and process adapters), `domain/`, and `config/`; `app/src/index.ts` is the composition root.
- `app/prisma/`: SQLite schema and migrations for jobs, vulnerabilities, and job events.
- `verification/scripts/generate-fixture.ts`: streaming generator for Trivy-shaped reports of a configurable size.
- `verification/scripts/memory/`: WSL/Compose acceptance runner, cgroup peak/limit checks, Trivy client/DB provenance, simultaneous 10K GET/POST workloads with an external client, real API scans, negative controls, and failure-path checks.
- `verification/src/`: self-test composition and disposable-database verification helpers outside the production application.
- `app/Dockerfile`, `app/.dockerignore`, `docker-compose.yml`: digest-pinned, multi-stage Node 24/Trivy 0.77.0 image and exact-byte constrained application runtime with independent data/workspace mounts; Prisma CLI remains a production dependency for startup migrations.
- `docker-compose.verification.yml`: optional override loaded with the root Compose file for the profiled `local-200m`, `local-256m`, and `disk-full` services; normal application Compose workflows do not load it.
- `bench/Dockerfile`, `bench/.dockerignore`, `docker-compose.benchmark.yml`: digest-pinned benchmark-only Node 24 image and independent Compose project, external application network, exact 536,870,912-byte memory limit, and `benchmark-data` volume at `/bench/data`.
- `front/Dockerfile`, `front/nginx/default.conf.template`, `docker-compose.front.yml`: digest-pinned Node build and unprivileged Nginx static runtime, SPA fallback, `/api` proxying, and unchanged host/container port behavior.
- `bench/`: self-contained npm benchmark package and Docker build context; local benchmark npm commands run from this directory.
- `bench/src/`: benchmark CLI/configuration, seeded corpus, bounded scheduler/runner, metrics/reporting, and resource sampling.
- `bench/prisma/`: independent benchmark schema, migrations, and generated-client configuration.
- `bench/scripts/`: benchmark CLI, Prisma/sampler launchers, and WSL orchestration with retained evidence and scoped cleanup.
- `bench/test/`: benchmark suites and typed helpers; `bench/test/index.ts` is the explicit cross-platform entry point.
- `README.md`: short human quick start, API usage, common configuration, and test entry points.
- `README-ai.md`: agent/reviewer installation, full configuration, server-pool, routine tests, memory self-test, benchmark, and acceptance/evidence instructions.
- `app/package.json`, `app/package-lock.json`, `app/tsconfig.json`: production application dependencies, scripts, and strict ESM TypeScript configuration.
- `verification/test/`: persistent application unit, component, and memory regression suites; `verification/test/index.ts` is the explicit cross-platform entry point, with typed shared helpers under `verification/test/helpers/`.
- `verification/package.json`, `verification/package-lock.json`, `verification/tsconfig.json`, `verification/tsconfig.test.json`: independent verification tooling, fixture/self-test commands, and strict no-emit type-checking.
- `bench/package.json`, `bench/package-lock.json`, `bench/tsconfig.json`, `bench/tsconfig.test.json`: benchmark dependencies, scripts, strict ESM TypeScript configuration, and no-emit source/test type-checking.
- `docs/Backend - Gadi .pdf`: assignment objectives, API contract, constraints, evaluation criteria, self-test, and submission requirements.
- `decisions.md`: the agreed design for the service (scope, API contract, layering, persistence, scanner modes, worker pool, security, observability, verification), including assumptions and trade-offs made where the brief is ambiguous. Implementation must follow it.

## Required runtime architecture

The required design is asynchronous and explicitly separates **controller**, **service**, and **worker** responsibilities.

### Scan submission

- Expose `POST /api/scan` as a REST endpoint.
- Accept a GitHub repository URL as input.
- Do not wait for cloning or scanning to finish.
- Immediately return a `scanId` and status `Queued`.
- Trigger the scan as a background job.

### Background scan pipeline

1. Clone the submitted repository into a temporary directory.
2. Run Trivy and write its output to a JSON file.
3. Process the result incrementally with Node.js streams, using an object-by-object parser such as `stream-json` or `bfj`.
4. Filter and store only vulnerabilities with `Severity: "CRITICAL"`.
5. Delete both the cloned repository and the JSON result file after processing. Cleanup must also be considered on failure paths.

Loading the complete Trivy result into memory is a pass/fail violation. In particular, the assignment forbids `fs.readFile` and `JSON.parse` on scan results. A stream pipeline that processes chunks or individual objects is required; merely wrapping whole-file loading in asynchronous code does not satisfy the requirement.

### Status reporting

- Expose `GET /api/scan/:scanId`.
- Report one of the exact states `Queued`, `Scanning`, `Finished`, or `Failed`.
- Include the list of critical vulnerabilities when the state is `Finished`.

Error handling is an evaluation criterion. The implementation must define behavior for Trivy failures and operational failures such as a full disk, while preserving accurate job state and cleanup.

## Technology stack

The assignment establishes the following stack:

- **Node.js** for the backend and stream-based report processing.
- **TypeScript**, with proper interfaces and avoidance of `any`; type safety is an explicit evaluation criterion.
- **Trivy**, installed locally or run through Docker, as the scanning engine.
- **OWASP NodeGoat** as the repository to fork for the exercise.

The assignment does not prescribe exact Node.js, TypeScript, parser-library, framework, or package-manager versions. Application and benchmark dependencies are installed in `app/node_modules/` and `bench/node_modules/`; consult `app/package.json` and `bench/package.json` for declared versions and the corresponding `package-lock.json` files and installed trees for resolved versions before using any framework or library-specific convention.

Optional extensions in the brief are:

- A very small **React** application that submits a repository URL, polls the status endpoint every two seconds, and displays finished results.
- A **GraphQL** API instead of REST, with a scan shape containing `id`, `status`, and `criticalVulnerabilities`.
- A `docker-compose.yml` with the application service limited to `mem_limit: 200m` to exercise the streaming implementation.

React and GraphQL are implemented as optional bonus components. The Compose memory-limit bonus is implemented with a configured `mem_limit: 200000000` and matching swap limit. The REST endpoints above remain the unchanged baseline contract; GraphQL is additionally exposed at `POST /api/graphql` with bounded finding pages.

## Build and run

Install, migrate, build, and run from the application directory:

```sh
cd app
npm ci
npm run prisma:deploy
npm run build
npm start
```

Other application commands, also run from `app/`, are `npm run dev` and `npm run prisma:deploy`.

Install and operate the independent application-verification package from `verification/`:

```sh
cd verification
npm ci
npm test
npm run test:typecheck
```

Other verification commands are `npm run test:coverage`, `npm run generate-fixture -- <output-path> <size-in-MiB>`, and `npm run self-test -- <report-path>`. The self-test builds the production application before exercising it.

Install and operate the independent benchmark package from `bench/`:

```sh
cd bench
npm ci
npm run benchmark:deploy
npm run bench -- <benchmark-options>
```

Other benchmark commands, also run from `bench/`, are `npm run benchmark:generate`, `npm run bench:report`, `npm run bench:compare`, `npm run bench:resume`, `npm test`, and `npm run test:typecheck`. No lint or formatter script is configured in the application, verification, or benchmark packages.

Generate a large fixture and run the verification self-test from `verification/` with:

```sh
npm run generate-fixture -- tmp/trivy-fixture.json 525
npm run self-test -- tmp/trivy-fixture.json
```

The self-test creates a Finished job in an isolated temporary SQLite database, removes it afterward, and logs finding counts and memory usage.

## Development conventions

The implementation uses Node.js 24+ ESM, TypeScript `strict` with `noUncheckedIndexedAccess`, and constructor/function injection. Production application TypeScript uses `.js` import specifiers. The no-emit verification package permits `.ts` specifiers only for verification-local modules executed directly by native Node from the read-only Docker mount. Follow these existing conventions:

- **Clean architecture is the primary goal** (see Project overview). Domain and service code must not import controller or infrastructure implementations. Application-owned contracts live in `app/src/service/ports/`; Prisma CLI, Trivy, Fastify, Pino, filesystem, subprocess, and `stream-json` implementations stay in outer adapters. Only `app/src/index.ts` selects concrete implementations.
- Preserve controller/service/worker separation. Workers coordinate use cases and ports without Trivy-specific scheduling; business policy belongs in domain/service code.
- Keep `JobStore`, `FindingStore`, and `AuditTrail` cohesive and use `ScanUnitOfWork` for atomic job-state/audit transitions.
- Use TypeScript interfaces for API and vulnerability data and avoid `any`.
- Keep memory use bounded by streaming Trivy output; never load or parse the complete report at once. Cap raw JSON strings, keys, and numbers before parser materialization. Limit ingestion batches to 500 findings and 1 MiB of retained data, and finding pages to 500 findings and 1 MiB with stable cursors. Status polls read metadata only. Unparameterized finished responses use cursor pages and incremental JSON output; optional `limit`/`cursor` requests return one bounded page. GraphQL operations also have depth, finding, root-field, mutation, 4,096 expanded-response-field, and conservative 16 MiB per-operation and aggregate estimated serialized-response budgets; aggregate reservations remain held through response completion. The self-test compares counts without loading findings. Bound HTTP admission to 1,024 sockets, bound metadata/finding reads with `API_CONCURRENCY`, cap durable queued jobs with `API_MAX_QUEUED_JOBS`, and persist submissions in serial batches of at most 100 jobs and audit events.
- Keep the asynchronous API contract and exact status values stable.
- Make temporary-repository and report-file cleanup reliable, including when processing fails.
- Surface scanner and filesystem failures as failed jobs rather than leaving jobs indefinitely queued or scanning.
- Keep container application data and scan workspaces independent: Compose mounts `APP_DATA_SOURCE` at `/app/data`, `APP_WORKSPACE_SOURCE` at `/workspace`, and sets `TMPDIR=/workspace`. Preserve the `code-guardian` project and `app-data` key for default volume reuse, mount whole host directories with UID 1000 writability, and do not treat `tmpfs` failure injection as a real device/quota limit.
- Keep optional frontend, GraphQL, and Docker work separate from the required backend path.

No formatter or linter is configured. Match the existing naming and code style, and run `npm run build` after changes.

## Testing and verification

From `verification/`, run the application routine suite with `npm test`, strict application/verification checking with `npm run test:typecheck`, and Node's per-file TypeScript coverage with `npm run test:coverage`. The explicit `verification/test/index.ts` entry imports all application suites; keep it current when adding files. `verification/tsconfig.test.json` includes `app/src/` and `verification/` with `noEmit`, so test builds do not write test output into `app/dist/`.

From `bench/`, run the independent benchmark suite with `npm test` and its strict source/test check with `npm run test:typecheck`. The explicit `bench/test/index.ts` entry imports all benchmark suites, and `bench/tsconfig.test.json` checks only benchmark sources, scripts, and tests. The verification package intentionally exercises application source and compiled output; application production code must not import verification code. The benchmark suite remains independent of both packages' sources, generated clients, databases, and test entry points.

Use `node:test`, `node:assert/strict`, and typed mocks/fakes at subprocess, clock, network, persistence, workspace, and service-port boundaries. Exercise real domain/service policy and orchestration; use real streaming-parser I/O, Fastify injection, and migration-built disposable SQLite databases where component behavior matters. Restore globals and fake clocks after each test. Routine tests must not open listening ports, invoke real Git/Trivy, touch the configured development database, retain whole expected-finding collections, or leave temporary state.

The routine memory regression streams 10,001 mixed-severity findings with ignored payloads and large retained CRITICAL fields through production report processing and the real Node 24 `node:sqlite`/SQLite finding store in a `--max-old-space-size=64 --max-semi-space-size=1` child. It requires exactly 2,501 CRITICAL findings, writes no batch over 500 findings or 1 MiB, reports peak sampled heap and maximum RSS, and enforces 48 MiB sampled-heap and 192 MiB RSS budgets. Incorrect counts, missing metrics, OOM, non-zero exits, and budget excess fail the test.

The README-documented 525 MiB fixture self-test and WSL behavioral checks remain required acceptance layers. Through WSL Ubuntu, `bash verification/scripts/memory/verify-wsl.sh all` runs the missing-accounting and OOM negative controls, simultaneous 10K GET/POST workloads with an external client, a 525 MiB fixture, two real local scans, two server-mode scans, scanner failure, a real 1 MiB clone-cap failure, and low-disk behavior under Compose's configured `mem_limit: 200000000` with swap disabled. The harness validates Docker's configured values and the kernel's page-aligned effective limit, records whole-container peak/headroom and Trivy's observed `VmHWM`, and rejects missing accounting, OOM, or any peak above the effective limit; the routine process-local memory regression and final Node RSS are not whole-container acceptance evidence. The separate `local-200m` and `local-256m` commands explicitly run real local Git/Trivy/API scans and the 525 MiB fixture through their `verification`-profile Compose services at exactly 200,000,000 and 256,000,000 bytes respectively; they do not claim Trivy generated the fixture, and current peak failures must be reported rather than assumed passing. The separate `large-scan` command runs one real VS Code scan and is intentionally excluded from `all`; current results are documented as high-risk evidence rather than assumed passing compliance.

Benchmark acceptance starts the app independently, then uses `bash bench/scripts/benchmark/verify-wsl.sh smoke` plus explicit mixed, capped real-scan, load, and soak commands from `README.md`. The generator runs outside the application's cgroup in `docker-compose.benchmark.yml` with its own `benchmark-data` volume. The wrapper requires an existing ready target, streams the compiled sampler through exec stdin/stdout into host evidence, mounts that evidence read-only, drains samples before reporting, and restricts cleanup to the benchmark Compose project while checking application identity/database state. All such measurements are attached-container and non-independent. Missing accounting is inconclusive, the unreachable-target failure is not a passing workload, and the eight-hour profile is routinely verified with fake-clock cycles plus a short real duration-bounded run rather than an unattended overnight claim.

From `front/`, run the Vitest/Testing Library suite with `npm test` and the strict TypeScript/production build with `npm run build`. Verify submission, two-second polling, bounded retry, cursor page loading, and result display after `Finished`. Passing a small-report test alone is not evidence that the out-of-memory requirement is satisfied.

## Security considerations

- Scan input crosses a trust boundary: it is an externally supplied GitHub repository URL that leads to local clone and scanner operations. When implementing process execution, do not interpolate the raw URL into a shell command.
- Trivy reports can be extremely large and are the central denial-of-service risk in this assignment. Preserve streaming and bounded-memory processing throughout the pipeline, including result extraction.
- Temporary clones and reports may contain proprietary source and vulnerability details. The required post-processing deletion should be preserved on both successful and failed scans.

## Delivery and deployment expectations

The assignment requires submission as a public GitHub repository. `README.md` provides the human quick start; `README-ai.md` documents installation, full configuration, API use, Trivy server pools, and the memory self-test. The configured GitHub `origin` is `git@github.com:zefir-o/code-guardian.git`; its visibility is not established by local Git configuration.

There is no Kubernetes manifest or production deployment process. The constrained Kubernetes pod remains a runtime assumption. Root Docker Compose configuration and WSL acceptance checks are implemented for local verification; passing evidence must cover every documented workload before the configuration is called compliant.
