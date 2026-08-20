FROM node:24.19.0-alpine

WORKDIR /workspace

RUN corepack enable && corepack install --global pnpm@11.12.0

ARG CHECKOUT_SCENARIO=good
ARG SERVICE_VERSION=v0.0.0

ENV CHECKOUT_SCENARIO=${CHECKOUT_SCENARIO}
ENV SERVICE_VERSION=${SERVICE_VERSION}

COPY . .

RUN pnpm install --frozen-lockfile && pnpm --filter @releaseguard/checkout build

EXPOSE 8081

CMD ["node", "apps/checkout/dist/main.js"]
