# Solution Architecture

A short overview for humans. See the [C4 diagrams](c4-architecture.md) or the [detailed technical reference](solution-architecture-reference.md).

## What the system does

```text
Submit GitHub URL
       ↓
Return scanId immediately
       ↓
Clone → scan with Trivy → stream JSON report
       ↓
Store CRITICAL findings → clean temporary files
       ↓
Client polls for Finished or Failed
```

## Main design choices

- **Clean boundaries.** Controllers handle HTTP, services contain business rules, workers run scans, and infrastructure adapters handle SQLite, Git, Trivy, and files.
- **Replaceable tools.** External tools sit behind interfaces. Replacing one still requires a concrete adapter; it is not a configuration-only plugin system.
- **Asynchronous and bounded.** Submissions return immediately. A small worker pool prevents unlimited concurrent scans.
- **Memory before throughput.** Reports are streamed, never loaded whole. High throughput is out of scope for this 256 MB-class assignment.
- **Bounded batches and pages.** Work is limited by both record count and retained bytes. A large finding cannot bypass the limit.
- **CRITICAL-only is a task constraint, not a design recommendation.** The assignment mandates discarding other severities, and the current filter is hard-coded—not configurable. A better general design would retain all validated findings and filter by severity at query time; that extension is proposed, not implemented.
- **REST and GraphQL together.** Both use the same services. The bonus GraphQL API does not replace the required REST API.
- **Durable but single-instance.** SQLite preserves jobs and results. Multiple app replicas would need PostgreSQL and a new job-claiming design.
- **Minimal UI.** The React app only demonstrates the scan workflow; it is not a full dashboard.
- **Authentication is out of scope.** There are no users, roles, or identity integration. The optional static API token is minimal protection, not a complete authentication design.
- **Audit history is available internally.** Every job state change is persisted in `job_events`. A public audit query API was not requested and does not exist yet, but one can be added over the stored events.
- **Cancellation should be added.** It was not requested and is not implemented. A production API should cancel queued or running scans and stop their subprocesses; otherwise a stale or unwanted task can keep consuming resources.

## Important runtime limitation

Git and the Trivy client currently run beside the API and share its memory. Trivy server mode moves vulnerability matching elsewhere, but Git and the client remain local. Isolated scan workers are future production work.

## Prisma caveat

Prisma 7's internal debug history can retain inserted finding data. A localized workaround clears that history after batches. It depends on Prisma internals, so Prisma upgrades must rerun the memory tests.

## Scope

This is a home-assignment solution, not a production platform. It deliberately avoids a service bus, DI framework, full dashboard, user management, and horizontal scaling. Correctness, clean architecture, and bounded memory come first.
