#!/usr/bin/env bash
set -euo pipefail

npm --prefix backend test
npm --prefix frontend run typecheck
npm --prefix frontend run build

if docker info >/dev/null 2>&1; then
  docker compose --profile test run --build --rm acceptance
else
  sudo docker compose --profile test run --build --rm acceptance
fi
