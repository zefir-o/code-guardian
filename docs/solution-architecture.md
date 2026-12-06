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

## Clone implementation evidence

Three approaches were measured against the real shallow Linux repository. **Even standard Git can be OOM-killed**, and no result below proves the complete Node + Git + Trivy pipeline is safe.

| Option | Short result |
| --- | --- |
| Restrictive standard Git 2.47.3 | Isolated 1.99 GB clones completed without OOM at 100 MB and 200 MB, but peaks of 107.3 MB and 213.3 MB exceeded their effective limits. Initial combined runs OOM-killed during clone; final-only walking let a 2.019 GB clone complete, but local Trivy then OOM-killed. |
| libgit2 1.9.0 | Default and tuned 100 MB clones OOM-killed. Tuned 200 MB completed, but its 202.4 MB peak still exceeded the limit. |
| gitoxide 0.62.0 | Default and tuned 100 MB clones OOM-killed; tuning reached checkout but did not complete it. |

Safe repository size and file-count limits are **not yet known**. Production-ready operation requires representative investigation and measurement, plus enforced configurable ceilings. `CLONE_MAX_BYTES` configures observed repository bytes; `CLONE_MAX_ENTRIES` configures directory entries visited by the size walk. Their defaults are guardrails, not proof that a repository will fit memory. See the detailed ADR-F05/F06 evidence and experiment READMEs.

## SQLite runtime

The application uses Node 24 `node:sqlite` behind the existing persistence ports. Prisma CLI remains only for deploying committed migrations; Prisma Client and the old debug-history workaround are removed. Root operations are serialized, and transaction/rollback, timestamp, finding-batch, and cursor behavior remain covered by component tests. `node:sqlite` is experimental, so Node upgrades must rerun persistence and memory acceptance.

## Scope

This is a home-assignment solution, not a production platform. It deliberately avoids a service bus, DI framework, full dashboard, user management, and horizontal scaling. Correctness, clean architecture, and bounded memory come first.
