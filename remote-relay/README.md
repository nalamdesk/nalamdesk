# NalamDesk remote-access relay

Carries connections to a clinic's NalamDesk Server without being able to read
them. The protocol is in
[remote-access-relay.md](../docs/architecture/remote-access-relay.md).

No NalamDesk Server connects to a relay yet: the connector is still to be built.

## Run it

```
npm ci && npm run build
NALAMDESK_RELAY_DOMAIN=relay.example.org npm start
```

It prints the relay address a clinic enters. Point DNS for the domain and
`*.` under it at the machine.

| Variable | Meaning |
|---|---|
| `NALAMDESK_RELAY_DOMAIN` | Required. Clinics are `<label>.<domain>`. |
| `NALAMDESK_RELAY_DATA` | Data directory, `/var/lib/nalamdesk-relay` by default. |
| `NALAMDESK_RELAY_OPEN` | `1` serves any clinic. Otherwise only those listed. |
| `NALAMDESK_RELAY_PORT` | Default 443. |
| `NALAMDESK_RELAY_HOST` | Default all addresses. |
| `NALAMDESK_RELAY_MEMORY_MB` | Bytes allowed to wait for slow readers, 128 by default. |

The data directory holds `host_key` (made on the first start; the relay address
depends on it, so keep it), `approved` (one clinic label per line, `#` for
comments) and `bindings.json` (which installation holds each name).

To change the host key without cutting clinics off, put the new private key in
`host_key.next` and restart: the printed address then lists both. Once clinics
have it, replace `host_key` with it.

## Test it

```
npm run typecheck && npm test
```

The tests use `openssl` to make a certificate.
