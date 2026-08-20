#!/usr/bin/env bash
set -euo pipefail

if ! command -v docker >/dev/null 2>&1; then
  echo 'Docker CLI is required. Install or start Docker Desktop first.' >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo 'Create .env from .env.example before building demo images.' >&2
  exit 1
fi

set -a
source .env
set +a

docker build --file apps/inventory/Dockerfile --tag "${INVENTORY_IMAGE}" .
docker build --file apps/gateway/Dockerfile --tag "${GATEWAY_IMAGE}" .
docker build --file apps/releaseguard-api/Dockerfile --tag "${RELEASEGUARD_API_IMAGE}" .
docker build --file apps/releaseguard-worker/Dockerfile --tag "${WORKER_IMAGE}" .
docker build \
  --build-arg CHECKOUT_SCENARIO=good \
  --build-arg SERVICE_VERSION="${BASELINE_VERSION}" \
  --file apps/checkout/Dockerfile \
  --tag "${CHECKOUT_IMAGE}:${BASELINE_VERSION}" \
  .
docker build \
  --build-arg CHECKOUT_SCENARIO="${CHECKOUT_CANARY_SCENARIO}" \
  --build-arg SERVICE_VERSION="${CANDIDATE_VERSION}" \
  --file apps/checkout/Dockerfile \
  --tag "${CHECKOUT_IMAGE}:${CANDIDATE_VERSION}" \
  .

docker image inspect \
  "${INVENTORY_IMAGE}" \
  "${GATEWAY_IMAGE}" \
  "${RELEASEGUARD_API_IMAGE}" \
  "${WORKER_IMAGE}" \
  "${CHECKOUT_IMAGE}:${BASELINE_VERSION}" \
  "${CHECKOUT_IMAGE}:${CANDIDATE_VERSION}" \
  --format '{{.RepoTags}} {{.Id}}'
