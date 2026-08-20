FROM node:24.19.0-alpine

WORKDIR /workspace

RUN corepack enable && corepack install --global pnpm@11.12.0

COPY . .

# The API imports the domain package's declaration and runtime output, so build
# it explicitly before the generated Prisma client and API application.
RUN pnpm install --frozen-lockfile \
  && pnpm --filter @releaseguard/domain build \
  && pnpm --filter @releaseguard/persistence build \
  && pnpm --filter @releaseguard/api build

EXPOSE 3000

CMD ["node", "apps/releaseguard-api/dist/main.js"]
