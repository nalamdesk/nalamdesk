# NalamDesk remote-access relay

Carries connections to a clinic's NalamDesk Server without being able to read
them. The protocol is in
[remote-access-relay.md](../docs/architecture/remote-access-relay.md).

Not ready to run yet: so far this holds the part that reads a visitor's
destination name.

```
npm ci && npm run typecheck && npm test
```
