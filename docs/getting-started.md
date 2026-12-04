# Getting Started

This quickstart starts Code Guardian, submits one scan, and runs the routine checks. Docker is recommended because the app image includes Git, Trivy 0.77.0, and preloaded scanner databases.

For architecture and current-versus-future behavior, see [Solution Architecture and Design Decisions](solution-architecture.md). For advanced configuration, Trivy server pools, benchmarks, and complete acceptance procedures, use the [full README](../README.md).

## 1. Start with Docker (recommended)

### On this Windows host: WSL Ubuntu

Install Docker with Compose and make it available in WSL Ubuntu. From Windows PowerShell:

```powershell
wsl.exe -d Ubuntu
```

Then, in the Ubuntu shell:

```sh
cd /path/to/code-guardian
docker compose up -d --build app
curl --fail http://localhost:3000/ready
```

The first build downloads image/package dependencies and Trivy databases. Startup applies the committed SQLite migrations. A successful readiness response is:

```json
{"status":"ready"}
```

### Any Docker host

From the repository root, the commands are the same:

```sh
docker compose up -d --build app
curl --fail http://localhost:3000/ready
```

No host Git or Trivy installation is needed for containerized scans. The default API address is <http://localhost:3000>.

## 2. Optional frontend

Start the backend first and wait for `/ready`. Then, from the repository root:

```sh
docker compose -f docker-compose.front.yml up -d --build frontend
```

Open <http://localhost:5173>. The UI submits a repository, polls every two seconds, and displays critical findings in 200-finding pages. It is intentionally minimal and does **not** support an app protected by `API_TOKEN`.

For local frontend development instead, see [Run the frontend locally](#run-the-frontend-locally).

## 3. First API scan and poll smoke test

Submit the public OWASP NodeGoat repository:

```sh
curl -i -X POST http://localhost:3000/api/scan \
  -H 'content-type: application/json' \
  -d '{"repositoryUrl":"https://github.com/OWASP/NodeGoat"}'
```

A successful submission returns HTTP **202** immediately:

```json
{"scanId":"<uuid>","status":"Queued"}
```

Copy the returned `scanId`, substitute it below, and poll until the state is `Finished` or `Failed`:

```sh
curl 'http://localhost:3000/api/scan/<scanId>'
```

The exact states are `Queued`, `Scanning`, `Finished`, and `Failed`. A failed result includes `errorCode` and `error`; inspect those fields and the app logs rather than repeatedly resubmitting immediately.

A finished response without query parameters streams all critical findings. For a bounded smoke-test result, request one page instead:

```sh
curl 'http://localhost:3000/api/scan/<scanId>?limit=20'
```

If the response includes `nextCursor`, request the next page with:

```sh
curl 'http://localhost:3000/api/scan/<scanId>?limit=20&cursor=<nextCursor>'
```

Only validated `CRITICAL` findings are currently stored; there is no severity filter parameter.

If you configured `API_TOKEN` for a locally run app, add this header to scan, GraphQL, and readiness requests:

```sh
-H "Authorization: Bearer <API_TOKEN>"
```

`GET /health` remains public. For local startup, set the variable on the process, for example `API_TOKEN='choose-a-secret' npm start` from `app/`.

## 4. Run the backend locally instead

Use this path when developing without the app container.

Prerequisites:

- Node.js **>=20.19 <25** (tested with Node.js 24)
- npm
- Git on `PATH`
- A reviewed Trivy **0.77.x** release on `PATH`; do not install an unreviewed `latest`

From the repository root:

```sh
cd app
npm ci
npm run prisma:deploy
npm run build
trivy --version
npm start
```

In another terminal, verify readiness:

```sh
curl --fail http://localhost:3000/ready
```

The local database is `app/data/code-guardian.db`; keep it to retain scan history. For automatic reloads during development, `npm run dev` from `app/` is an alternative to the build/start pair.

### Run the frontend locally

With the backend running, open another terminal at the repository root:

```sh
cd front
npm ci
npm run dev
```

Open <http://localhost:5173>. Vite proxies `/api` to `http://localhost:3000` by default; set `API_PROXY_TARGET` if the backend listens elsewhere.

## 5. Routine tests

With local prerequisites and installed dependencies, run from the repository root:

```sh
cd app
npm test
```

This includes strict application source/test type-checking, unit/component tests, and the process-local streaming memory regression. Optional coverage is:

```sh
npm run test:coverage
```

Run the frontend checks separately:

```sh
cd ../front
npm test
npm run build
```

Routine tests do not invoke real Git/Trivy scans or prove whole-container memory compliance.

## 6. 525 MiB memory self-test

Build the backend first as shown above. From `app/`, generate the deterministic 525 MiB Trivy-shaped fixture and run the production report-processing path with the documented 150 MiB old-space limit:

```sh
npm run generate-fixture -- tmp/trivy-fixture.json 525
node --max-old-space-size=150 dist/index.js --self-test tmp/trivy-fixture.json
```

The generator streams the fixture to disk. The self-test uses an isolated temporary SQLite database, compares parsed and persisted counts without loading every finding, and deletes that temporary database afterward. It does not modify the normal app database. The generated fixture remains at `app/tmp/trivy-fixture.json` and can be removed after the check:

```sh
rm tmp/trivy-fixture.json
```

This is a Node process/old-space check, **not** evidence that Git, Trivy, Prisma, page cache, and the whole container fit the Compose memory limit.

For WSL whole-container acceptance, return to the repository root and run:

```sh
bash app/scripts/memory/verify-wsl.sh all
```

That suite includes the fixture, real local/server scans, HTTP load, cgroup checks, and failure paths. The separate `large-scan` workload is intentionally excluded from `all`; see [Whole-container acceptance](../README.md#whole-container-acceptance) before interpreting results.

## Useful URLs

| URL | Purpose |
| --- | --- |
| <http://localhost:3000/health> | Public process liveness |
| <http://localhost:3000/ready> | Database and worker readiness |
| `POST http://localhost:3000/api/scan` | Submit a repository through REST |
| `GET http://localhost:3000/api/scan/<scanId>` | Poll status or retrieve findings |
| `POST http://localhost:3000/api/graphql` | GraphQL transport; no GET route or built-in browser IDE is provided |
| <http://localhost:5173> | Optional frontend, when started |

## Stop, restart, and clean up safely

Stop a locally started backend with `Ctrl+C`; its SQLite database remains under `app/data/`.

For Docker, run these commands from the repository root:

```sh
# Stop the app but keep its container and named volumes.
docker compose stop app

# Start it again without rebuilding.
docker compose up -d app

# Remove app-project containers/networks but preserve named volumes and scan history.
docker compose down

# Stop/remove only the optional frontend project.
docker compose -f docker-compose.front.yml down
```

The default named volumes retain the app database (`app-data`) and workspace (`app-workspace`) across ordinary `down` and container recreation.

**Do not use `docker compose down --volumes` for routine cleanup.** It deliberately deletes the project's named volumes, including persisted scan history. Likewise, do not delete `app/data/` unless local scan history is intentionally disposable.

## Basic troubleshooting

### `/ready` is unreachable or returns 503

```sh
docker compose ps
docker compose logs app
```

Wait for migrations/startup to finish and check for invalid configuration, database, or workspace errors. For a local process, confirm `npm run prisma:deploy` and `npm run build` succeeded and that `npm start` is still running.

### Submission returns 400

The default policy accepts HTTPS GitHub owner/repository URLs such as `https://github.com/OWASP/NodeGoat`. Credentials, query strings, fragments, unsupported hosts, and IP-literal hosts are rejected. Custom allowlists and all other settings are documented in [Configuration](../README.md#configuration).

### Requests return 401

The app has `API_TOKEN` configured. Send `Authorization: Bearer <API_TOKEN>` to every endpoint except `GET /health`. The optional frontend cannot supply this token; use the API directly or run an unprotected local instance only where appropriate.

### A scan stays `Queued`

Check `/ready` and the app logs. In server mode, workers wait until a configured Trivy server passes health/version checks. Server setup and pool behavior are in the [Trivy server pool guide](../README.md#trivy-server-pool).

### A scan reaches `Failed`

Read its `errorCode` and `error`. Common causes include clone timeout/size limits, Git or Trivy execution failure, malformed/oversized report values, and insufficient workspace space. Use `docker compose logs app` for container diagnostics. Server-mode scans are not automatically retried after a mid-scan failure.

### The app container is OOM-killed or exceeds its memory check

The Compose limit is exactly 200,000,000 bytes with no swap, while Node old space is capped separately at 64 MiB. Streaming the report does not bound Git or Trivy. Large real repositories have historically failed strict whole-container limits even when the scan itself finished; do not treat the self-test as proof of container compliance. Use representative acceptance measurements and see the [runtime risk discussion](../README.md#trivy-and-total-process-memory--high-risk) and [isolation recommendation](solution-architecture.md#adr-f02-isolate-git-and-scanner-execution-from-the-api--proposed--future).

### The frontend cannot reach the API

Confirm the backend is ready before starting the separate frontend Compose project. For local Vite, check `API_PROXY_TARGET`. For custom Docker networks, data bind mounts, ports, and UID 1000 writability, use the advanced [Docker runtime documentation](../README.md#constrained-docker-runtime) rather than changing or deleting volumes blindly.
