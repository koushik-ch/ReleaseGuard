#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo 'Docker CLI is required. Install or start Docker Desktop first.' >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo 'Create .env from .env.example before verifying demo services.' >&2
  exit 1
fi

set -a
source .env
set +a

docker compose up -d inventory checkout-stable checkout-canary gateway

for _ in {1..30}; do
  if curl --fail --silent --show-error "http://localhost:${GATEWAY_PORT:-8080}/health" >/dev/null; then
    break
  fi
  sleep 1
done

curl --fail --silent --show-error "http://localhost:${GATEWAY_PORT:-8080}/health"

curl --fail --silent --show-error \
  --request POST \
  --header "Authorization: Bearer ${GATEWAY_ADMIN_TOKEN}" \
  --header 'Content-Type: application/json' \
  --data "{\"releaseId\":\"92f26917-56a2-4a2d-9c6a-b5f0768f5ac2\",\"expectedGeneration\":0,\"expectedCandidateVersion\":\"${CANDIDATE_VERSION}\",\"stablePercentage\":80,\"canaryPercentage\":20}" \
  "http://localhost:${GATEWAY_PORT:-8080}/admin/traffic"

curl --fail --silent --show-error \
  --request POST \
  --header 'Content-Type: application/json' \
  --data '{"items":[{"productId":"sku-lamp","quantity":1},{"productId":"sku-chair","quantity":2}]}' \
  "http://localhost:${GATEWAY_PORT:-8080}/checkout"
