# Getting Started

Start Code Guardian and scan one repository. Docker is the easiest option.

For the design, see [Solution Architecture](solution-architecture.md). For advanced configuration and acceptance tests, see the [full README](../README.md).

## Option A: Docker

Prerequisite: Docker with Compose. On Windows, run the commands in WSL Ubuntu from the repository checkout.

```sh
docker compose up -d --build app
curl --fail http://localhost:3000/ready
```

The API is now at <http://localhost:3000>. The image already contains Git, Trivy, and its scanner databases.

Optional UI:

```sh
docker compose -f docker-compose.front.yml up -d --build frontend
```

Open <http://localhost:5173>.

## Option B: Run locally

Prerequisites: Node.js 20.19–24, npm, Git, and a reviewed Trivy 0.77.x release on `PATH`.

From the repository root:

```sh
cd app
npm ci
npm run prisma:deploy
npm run build
npm start
```

Check from another terminal:

```sh
curl --fail http://localhost:3000/ready
```

For automatic reloads, use `npm run dev` instead of `npm start`.

Optional local UI, from another terminal at the repository root:

```sh
cd front
npm ci
npm run dev
```

## Try a scan

Submit OWASP NodeGoat:

```sh
curl -X POST http://localhost:3000/api/scan \
  -H 'content-type: application/json' \
  -d '{"repositoryUrl":"https://github.com/OWASP/NodeGoat"}'
```

The immediate response contains a `scanId`:

```json
{"scanId":"<uuid>","status":"Queued"}
```

Replace `<scanId>` and poll until `Finished` or `Failed`:

```sh
curl 'http://localhost:3000/api/scan/<scanId>?limit=20'
```

Only CRITICAL findings are returned. Remove `?limit=20` to stream the complete result.

## Run the checks

From `app/`, after `npm ci`:

```sh
npm test
```

The larger streaming check creates a 525 MiB fixture and needs enough free disk space:

```sh
npm run build
npm run generate-fixture -- tmp/trivy-fixture.json 525
node --max-old-space-size=150 --max-semi-space-size=1 dist/index.js --self-test tmp/trivy-fixture.json
rm tmp/trivy-fixture.json
```

This checks the Node report-processing path, not total Git/Trivy/container memory. See [Whole-container acceptance](../README.md#whole-container-acceptance) for the full runtime checks.

## Stop safely

- Local app: press `Ctrl+C`.
- Docker app: `docker compose stop app`.
- Remove Docker containers but keep scan history: `docker compose down`.
- **Do not add `--volumes` unless you intentionally want to delete scan history.**

## If something goes wrong

- Inspect Docker logs with `docker compose logs app`.
- A `Failed` scan includes `errorCode` and `error` in its status response.
- Large repositories can exceed the memory budget even when report streaming works correctly.
- The optional UI does not support an app protected by `API_TOKEN`.
