#!/usr/bin/env bash
set -euo pipefail
cd /bench
node /bench/node_modules/tsx/dist/cli.mjs /bench/scripts/benchmark-prisma.ts migrate deploy
exec node /bench/node_modules/tsx/dist/cli.mjs /bench/scripts/benchmark.ts "$@"
