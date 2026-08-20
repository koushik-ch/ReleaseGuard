FROM node:24.19.0-alpine

WORKDIR /workspace

RUN corepack enable && corepack install --global pnpm@11.12.0

COPY . .

RUN pnpm install --frozen-lockfile \
  && pnpm --filter @releaseguard/domain build \
  && pnpm --filter @releaseguard/persistence build \
  && pnpm --filter @releaseguard/worker build

CMD ["node", "apps/releaseguard-worker/dist/index.js"]
