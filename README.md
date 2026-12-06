# Code Guardian

Code Guardian is an asynchronous Node.js/TypeScript service that clones a GitHub repository, scans it with Trivy, and returns only **CRITICAL** vulnerabilities. It uses Fastify, Node 24 `node:sqlite`, and streaming JSON report processing.

## Run the app

### Docker Compose

Requires Docker with Compose. On Windows, use WSL Ubuntu with Docker available.

```sh
docker compose up -d --build app
curl http://localhost:3000/ready
```

The API listens on **http://localhost:3000**. Stop it with:

```sh
docker compose down
```

Application data and scan workspaces use Docker volumes. Ordinary `down` preserves application data; `down --volumes` deletes it.

### Local Node.js

Requirements:

- Node.js **24.x** (`node:sqlite` is experimental)
- npm
- Git on `PATH`
- Trivy **0.77.x** on `PATH` for local scanning

From the repository root:

```sh
cd app
npm ci
npm run prisma:deploy
npm run build
trivy --version
npm start
```

For development with automatic reload:

```sh
npm run dev
```

The default database is `app/data/code-guardian.db`. Set `CODE_GUARDIAN_DATABASE_URL` to use another SQLite `file:` location.

## Submit and read a scan

```sh
curl -i -X POST http://localhost:3000/api/scan \
  -H 'content-type: application/json' \
  -d '{"repositoryUrl":"https://github.com/OWASP/NodeGoat"}'
```

A valid submission returns HTTP 202 immediately:

```json
{"scanId":"<uuid>","status":"Queued"}
```

Poll the result:

```sh
curl http://localhost:3000/api/scan/<uuid>
```

The status is exactly `Queued`, `Scanning`, `Finished`, or `Failed`. A finished result contains `criticalVulnerabilities`; failures include `errorCode` and `error`.

For one bounded page, use `?limit=200`. Continue with the returned `nextCursor`:

```sh
curl 'http://localhost:3000/api/scan/<uuid>?limit=200&cursor=<nextCursor>'
```

Other endpoints:

- `GET /health`: public liveness probe
- `GET /ready`: database and worker readiness
- `POST /api/graphql`: optional GraphQL mutation/query API

If `API_TOKEN` is set, every endpoint except `/health` requires `Authorization: Bearer <API_TOKEN>`.

## Optional frontend

Start the application first, then run:

```sh
docker compose -f docker-compose.front.yml up -d --build frontend
```

Open **http://localhost:5173**. The frontend submits repositories, polls every two seconds, and displays paged critical findings. It cannot be used with an application protected by `API_TOKEN`.

For local frontend development:

```sh
cd front
npm ci
npm run dev
```

## Common configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `API_TOKEN` | empty | Optional bearer authentication |
| `SCAN_WORKERS` | `2` locally, `1` in Compose | Maximum concurrent scan pipelines |
| `TRIVY_MODE` | `local` | `local` process or `server` mode |
| `TRIVY_SERVERS` | empty | Comma-separated server URLs required in server mode |
| `TRIVY_TIMEOUT_MS` | `900000` | Scanner deadline in milliseconds |
| `CLONE_MAX_BYTES` | `1073741824` | Final observed clone-size limit, including `.git` |
| `CLONE_MAX_ENTRIES` | `1000000` | Final directory-entry traversal limit |
| `SHUTDOWN_TIMEOUT_MS` | `30000` | Graceful-shutdown deadline |

See [README-ai.md](README-ai.md) for all settings, server-pool behavior, storage mounts, and operational caveats.

## Tests and verification

Run the application unit/component/memory suite:

```sh
cd verification
npm ci
npm test
```

Frontend and benchmark checks:

```sh
npm --prefix front test
npm --prefix front run build
npm --prefix bench test
```

The full Docker/WSL acceptance harness is documented in [README-ai.md](README-ai.md). From the repository checkout in WSL Ubuntu:

```sh
bash verification/scripts/memory/verify-wsl.sh build
bash verification/scripts/memory/verify-wsl.sh all
```

## Memory status

The constrained Compose runtime uses exactly **200,000,000 bytes with no swap**. The repository contains passing NodeGoat and 525 MiB report evidence, but **strict large-repository acceptance remains unmet**. Do not infer arbitrary-repository or 200 MB Linux compliance from a successful small scan or from report streaming alone.

Current measurements, including failed VS Code/Linux attempts and clone-tool experiments, are retained in [README-ai.md](README-ai.md) and `tmp/memory-evidence/`.

## Documentation

- [Getting started](docs/getting-started.md)
- [Architecture overview](docs/solution-architecture.md)
- [Detailed technical reference](docs/solution-architecture-reference.md)
- [Design decisions](decisions.md)
- [Agent/reviewer reference and verification details](README-ai.md)
