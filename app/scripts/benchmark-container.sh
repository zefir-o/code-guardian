#!/usr/bin/env bash
set -euo pipefail
cd /app
node /app/node_modules/tsx/dist/cli.mjs /app/scripts/benchmark-prisma.ts migrate deploy
exec node /app/node_modules/tsx/dist/cli.mjs /app/scripts/benchmark.ts "$@"
