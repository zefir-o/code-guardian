#!/usr/bin/env bash
set -euo pipefail
exec node /bench/dist/src/resource-sampler.js "$@"
