# The sealed records service, for a trial with made-up data. Build from the
# desktop/ folder:
#   docker build -f packaging/sealed/Dockerfile -t nalamdesk-sealed .
# It serves the sealed pages and keeps what devices send, which it cannot read.
# It listens on plain HTTP: put TLS in front of it.

ARG NODE_IMAGE=node:22-bookworm

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY . .
ARG NALAMDESK_BUILD_COMMIT
# Where NalamDesk Cloud is. Without them the pages offer neither ABDM nor online booking.
ARG NALAMDESK_RELAY_URL
ARG NALAMDESK_BOOKING_API_URL
RUN npm run build:sealed

FROM ${NODE_IMAGE}-slim
LABEL org.opencontainers.image.title="NalamDesk sealed records (trial)" \
      org.opencontainers.image.source="https://github.com/nalamdesk/nalamdesk" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

RUN groupadd --system --gid 10001 nalamdesk \
    && useradd --system --uid 10001 --gid nalamdesk --home-dir /var/lib/sealed --shell /usr/sbin/nologin nalamdesk \
    && install -d -o nalamdesk -g nalamdesk -m 0700 /var/lib/sealed

COPY --from=build /src/dist/sealed-tools/journal.js /src/dist/sealed-tools/invite.js /opt/sealed/
COPY --from=build /src/dist/sealed-web /opt/sealed/web

ARG NALAMDESK_RELAY_URL
ARG NALAMDESK_BOOKING_API_URL
ENV NALAMDESK_SEALED_DATA=/var/lib/sealed \
    NALAMDESK_RELAY_URL=$NALAMDESK_RELAY_URL \
    NALAMDESK_BOOKING_API_URL=$NALAMDESK_BOOKING_API_URL \
    NALAMDESK_SEALED_WEB=/opt/sealed/web \
    NALAMDESK_SEALED_HOST=0.0.0.0 \
    NALAMDESK_SEALED_PORT=3900
VOLUME ["/var/lib/sealed"]
EXPOSE 3900
USER nalamdesk

# NALAMDESK_SEALED_RECORDS=1 must be given: without it the service does not start.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:3900/healthz').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"]

CMD ["node", "/opt/sealed/journal.js"]
