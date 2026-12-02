# Code Guardian Service

## Project overview

This directory contains the brief for a technical home assignment named **"Code Guardian"**. The requested product is a high-performance backend service that wraps the Trivy security scanner and processes very large security reports without exhausting memory.

The assignment's target repository is a GitHub fork of **OWASP NodeGoat**. The service must accept a GitHub repository URL, scan a clone of that repository with Trivy, and retain only vulnerabilities whose severity is `CRITICAL`. The design must remain viable in a constrained runtime such as a Kubernetes pod with 256 MB RAM and must handle Trivy JSON output of 500 MB or more.

**Main goals (in priority order):**

1. **Clean architecture (PRIMARY GOAL).** The codebase must demonstrate clear separation of concerns with well-defined layers (controller / service / worker), dependency direction pointing inward (controllers depend on services, services on domain abstractions, never the reverse), and no business logic leaking into transport or infrastructure code. Every reviewer must be able to see at a glance which layer owns which responsibility. When forced to choose between a shortcut and architectural clarity, choose clarity.
2. Memory efficiency under the streaming constraint (pass/fail for the assignment).
3. Robust error handling, type safety, and observability.

**Current implementation status:** the core backend is implemented in strict ESM TypeScript with Fastify, Prisma/SQLite, Trivy local and server modes, a bounded worker pool, streaming CRITICAL-only report processing, durable job events, restart recovery, structured logging, graceful shutdown, and a 500 MiB+ fixture self-test. `README.md`, the npm lockfile, and committed Prisma migrations are present. There is no persistent automated test suite, Dockerfile, or Compose file.

The authoritative assignment details are in `docs/Backend - Gadi .pdf`.

## Current directory layout

- `src/`: application code separated into `controller/`, `service/` (including `ports/`), `worker/`, `infrastructure/` (persistence, scanner, filesystem, Git, report, logging, and process adapters), `domain/`, and `config/`; `src/index.ts` is the composition root.
- `prisma/`: SQLite schema and migrations for jobs, vulnerabilities, and job events.
- `scripts/generate-fixture.ts`: streaming generator for Trivy-shaped reports of a configurable size.
- `README.md`: installation, configuration, API, server-pool, and memory self-test instructions.
- `package.json`, `package-lock.json`, `tsconfig.json`: Node.js dependencies, scripts, and strict ESM TypeScript configuration.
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

No exact Node.js, TypeScript, parser-library, framework, or package-manager versions are specified, and no dependencies are installed in this directory. Confirm the actual manifests before using any framework or library-specific convention.

Optional extensions in the brief are:

- A very small **React** application that submits a repository URL, polls the status endpoint every two seconds, and displays finished results.
- A **GraphQL** API instead of REST, with a scan shape containing `id`, `status`, and `criticalVulnerabilities`.
- A `docker-compose.yml` with the application service limited to `mem_limit: 200m` to exercise the streaming implementation.

These are bonuses, not current components. The REST endpoints above are the baseline contract; GraphQL is an optional alternative rather than an additional implemented API.

## Build and run

Install, migrate, build, and run with:

```sh
npm ci
npm run prisma:deploy
npm run build
npm start
```

Other available commands are `npm run dev`, `npm run prisma:generate`, and `npm run generate-fixture -- <output-path> <size-in-MiB>`. No lint, formatter, or persistent test-runner script is configured.

Generate a large fixture and run the post-build memory check with:

```sh
npm run generate-fixture -- tmp/trivy-fixture.json 525
node --max-old-space-size=150 dist/index.js --self-test tmp/trivy-fixture.json
```

The self-test creates a Finished job in the local development database and logs finding counts and memory usage.

## Development conventions

The implementation uses Node.js 20+ ESM, TypeScript `strict` with `noUncheckedIndexedAccess`, `.js` import specifiers in TypeScript source, and constructor/function injection. Follow these existing conventions:

- **Clean architecture is the primary goal** (see Project overview). Domain and service code must not import controller or infrastructure implementations. Application-owned contracts live in `src/service/ports/`; Prisma, Trivy, Fastify, Pino, filesystem, subprocess, and `stream-json` implementations stay in outer adapters. Only `src/index.ts` selects concrete implementations.
- Preserve controller/service/worker separation. Workers coordinate use cases and ports without Trivy-specific scheduling; business policy belongs in domain/service code.
- Keep `JobStore`, `FindingStore`, and `AuditTrail` cohesive and use `ScanUnitOfWork` for atomic job-state/audit transitions.
- Use TypeScript interfaces for API and vulnerability data and avoid `any`.
- Keep memory use bounded by streaming Trivy output; never load or parse the complete report at once. Status polls read metadata only, finished findings use cursor pages and incremental JSON output, and the self-test compares counts without loading findings.
- Keep the asynchronous API contract and exact status values stable.
- Make temporary-repository and report-file cleanup reliable, including when processing fails.
- Surface scanner and filesystem failures as failed jobs rather than leaving jobs indefinitely queued or scanning.
- Keep optional frontend, GraphQL, and Docker work separate from the required backend path.

No formatter or linter is configured. Match the existing naming and code style, and run `npm run build` after changes.

## Testing and verification

No persistent test suite or test runner is configured. The README-documented fixture self-test and behavioral checks are the primary verification:

1. Generate at least a 500 MiB report and run the built self-test with `node --max-old-space-size=150 dist/index.js --self-test <report>`.
2. Exercise a real scan through the API and confirm submission returns immediately with `Queued` and a `scanId`.
3. Verify processing completes without loading the entire result into memory and returns only `CRITICAL` vulnerabilities.
4. Verify removal of both the temporary clone and Trivy JSON file, including after scanner or filesystem failures.
5. Exercise Trivy failure and disk-full behavior and confirm that the job becomes `Failed` with appropriate error handling.
6. If the Docker bonus is implemented, also verify streaming under the Compose `mem_limit: 200m` setting.

For the optional React client, verify submission, two-second polling, and result display after `Finished`. Passing a small-report test alone is not evidence that the out-of-memory requirement is satisfied.

## Security considerations

- Scan input crosses a trust boundary: it is an externally supplied GitHub repository URL that leads to local clone and scanner operations. When implementing process execution, do not interpolate the raw URL into a shell command.
- Trivy reports can be extremely large and are the central denial-of-service risk in this assignment. Preserve streaming and bounded-memory processing throughout the pipeline, including result extraction.
- Temporary clones and reports may contain proprietary source and vulnerability details. The required post-processing deletion should be preserved on both successful and failed scans.

## Delivery and deployment expectations

The assignment requires submission as a public GitHub repository. `README.md` now documents local installation, configuration, API use, Trivy server pools, and the memory self-test; no public remote has been configured by the implementation work.

There is no implemented deployment process. The constrained Kubernetes pod is a runtime assumption for design and testing, not an included Kubernetes manifest. Docker Compose with a 200 MB application memory limit is optional bonus work; it should not be documented as existing deployment infrastructure until added.

There is no implemented deployment process. The constrained Kubernetes pod is a runtime assumption for design and testing, not an included Kubernetes manifest. Docker Compose with a 200 MB application memory limit is optional bonus work; it should not be documented as existing deployment infrastructure until added.
