#!/usr/bin/env bash
set -euo pipefail
exec node /app/node_modules/tsx/dist/cli.mjs /app/scripts/benchmark-resource-sampler.ts "$@"
