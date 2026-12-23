# The remote-access relay. Build from this folder:
#   docker build -t nalamdesk-relay .
# See README.md for running it.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
# ssh2's optional native code would need a compiler; it runs without.
RUN npm ci --omit=optional --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev --omit=optional

FROM ${NODE_IMAGE}
ARG VERSION=dev
LABEL org.opencontainers.image.title="NalamDesk remote-access relay" \
      org.opencontainers.image.description="Carries sealed connections to clinics behind a router" \
      org.opencontainers.image.source="https://github.com/nalamdesk/nalamdesk" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}"

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
RUN install -d -o node -g node -m 0700 /var/lib/nalamdesk-relay

ENV NALAMDESK_RELAY_DATA=/var/lib/nalamdesk-relay
# The host key, the approved list and who holds each name. Mount a volume here.
VOLUME ["/var/lib/nalamdesk-relay"]
EXPOSE 443
# Docker lets an ordinary user listen on 443 inside a container.
USER node

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["node", "-e", "require('net').connect(Number(process.env.NALAMDESK_RELAY_PORT)||443,process.env.NALAMDESK_RELAY_HOST||'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))"]

CMD ["node", "dist/main.js"]
