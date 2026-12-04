# C4 Architecture

A visual view of the **current** system. For rationale, see [Design Decisions](solution-architecture-reference.md#design-decisions).

## Level 1 — System context

```mermaid
flowchart LR
    User["User"]
    UI["Optional React UI"]
    CG["Code Guardian"]
    Repo["GitHub repository"]
    TS["Optional Trivy server"]

    User -->|"REST / GraphQL"| CG
    User -->|"Browser"| UI
    UI -->|"API proxy"| CG
    CG -->|"Clone"| Repo
    CG -.->|"Server-mode scanning"| TS
```

Code Guardian accepts a repository URL, scans it asynchronously, and returns its status and CRITICAL findings.

## Level 2 — Containers and runtime processes

```mermaid
flowchart LR
    Browser["Browser / API client"]
    UI["React + Nginx<br/>front/"]

    subgraph App["Application container or local host"]
        API["Node.js application<br/>Fastify + services + workers"]
        Git["Git process"]
        Trivy["Trivy client process"]
    end

    DB[("SQLite database<br/>Prisma")]
    Files[("Temporary workspace<br/>clone + JSON report")]
    Repo["GitHub repository"]
    TS["Optional external Trivy server"]

    Browser -->|"REST / GraphQL"| API
    Browser -->|"HTTP"| UI
    UI -->|"API proxy"| API
    API -->|"Read / write"| DB
    API -->|"Read report"| Files
    API -->|"Spawn"| Git
    API -->|"Spawn"| Trivy
    Git -->|"Clone"| Repo
    Git -->|"Write clone"| Files
    Trivy -->|"Read clone; write report"| Files
    Trivy -.->|"Server mode"| TS
```

Git and the Trivy client currently share the application's memory boundary. Moving them to isolated workers is future work.

## Level 3 — Backend components

```mermaid
flowchart TB
    subgraph Transport["Controllers"]
        REST["REST controller"]
        GQL["GraphQL controller"]
    end

    subgraph Application["Services and workers"]
        Service["ScanService"]
        Worker["Worker pool"]
        Pipeline["ScanPipeline"]
        Report["ReportProcessingService"]
    end

    subgraph Contracts["Application-owned ports"]
        Stores["Job / Finding / Audit stores"]
        Tools["Scanner / Cloner / Workspace"]
        Reader["ReportReader"]
    end

    subgraph Adapters["Infrastructure adapters"]
        Prisma["Prisma / SQLite"]
        External["Git / Trivy / filesystem"]
        Stream["stream-json reader"]
    end

    REST --> Service
    GQL --> Service
    Worker --> Pipeline
    Service --> Stores
    Pipeline --> Tools
    Pipeline --> Report
    Report --> Stores
    Report --> Reader
    Stores --> Prisma
    Tools --> External
    Reader --> Stream
```

Arrows show runtime calls. Concrete adapters are selected only in `app/src/index.ts`.

- **API:** submit and poll; no scanning in request handlers.
- **Worker:** prepare → clone → scan → stream → store → clean up.
- **Policy:** only validated CRITICAL findings are currently retained.
