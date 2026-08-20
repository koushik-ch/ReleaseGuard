FROM node:24.19.0-alpine

WORKDIR /workspace

RUN corepack enable && corepack install --global pnpm@11.12.0

COPY . .

RUN pnpm install --frozen-lockfile && pnpm --filter @releaseguard/gateway build

EXPOSE 8080

CMD ["node", "apps/gateway/dist/main.js"]
