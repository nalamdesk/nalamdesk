# Caddy with the rate limiter, which the stock image does not have. A tag is
# published once: when changing versions here, change CADDY_IMAGE
# (infra/clinics-stack.ts and .github/workflows/deploy-clinics.yml) together.
FROM caddy:2.11-builder AS build
RUN xcaddy build --with github.com/mholt/caddy-ratelimit@v0.1.0
FROM caddy:2.11
COPY --from=build /usr/bin/caddy /usr/bin/caddy
