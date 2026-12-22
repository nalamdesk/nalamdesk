# Caddy with the rate limiter, which the stock image does not have. Built on the
# host; keep the tag in CADDY_IMAGE (infra/clinics-stack.ts) in step with this.
FROM caddy:2.11-builder AS build
RUN xcaddy build --with github.com/mholt/caddy-ratelimit@v0.1.0
FROM caddy:2.11
COPY --from=build /usr/bin/caddy /usr/bin/caddy
