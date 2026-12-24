# NalamDesk Server: network and auth

How clients reach a NalamDesk Server and sign in (milestone 3 of
[ADR 0001](0001-headless-server.md), issue #193).

## HTTPS

The server only serves HTTPS. Pick one:

| Setup | Config | Join codes pin the certificate? |
|---|---|---|
| Self-signed (default) | nothing; made once in `<dataDir>/tls/` | Yes |
| Operator certificate | `NALAMDESK_TLS_CERT`, `NALAMDESK_TLS_KEY` (PEM files) | No, verified against system CAs |
| Reverse proxy ends TLS | `NALAMDESK_TLS=proxy` | No, verified against system CAs |

`NALAMDESK_PUBLIC_HOSTNAMES` adds names or IPs to the self-signed certificate.

The self-signed certificate and its key are also kept in the encrypted
database, so backups carry them: a restore on another computer serves the same
certificate, and joined computers need not join again. The database's copy
wins over different files in `tls/`. The files stay for earlier versions.

`nalamdesk-server new-keys` replaces the certificate, the remote-access keys if
any, and the session signing key. A restore keeps replaced keys over the ones
in an older backup. Our hosting sets `NALAMDESK_HOSTED=1`: such a server drops
the keys a clinic brought, never makes remote-access keys, and leaves a mark so
that a clinic moving back gets new ones.

## Joining a computer

1. An admin issues a join code: `nalamdesk-server join-code`, or
   `POST /api/admin/join-codes { deviceName? }` from a signed-in admin.
   Codes look like `7K2QM-9XR4T-B3N8D-HV6WC`, last 15 minutes and work once.
2. The code is an 8-character secret followed by the first 12 characters of
   the certificate's SHA-256 fingerprint (Crockford base32). On first
   contact the client checks the server's certificate against that prefix
   (`joinCodeMatchesFingerprint` in `src/shared/join-code.ts`). A prefix of
   all zeros means "not pinned: verify against system CAs".
3. The client calls `POST /api/devices/join { code, name }` and gets
   `{ deviceId, deviceToken, tls: { selfSigned, fingerprint256 } }`. It keeps
   the token and, for a self-signed certificate, the certificate. Later
   connections must present its public key, so the server can renew the
   certificate with the same key.
4. Every later request sends `X-NalamDesk-Device: <deviceToken>`.
5. The app also has a key pair of its own (EC P-256). It sends the public half
   with the join, and at every start to `POST /api/devices/key` with its
   device token, so computers joined earlier register one too. The server keeps
   its SHA-256; the first key stays. `POST /api/devices/key` answers only on the
   clinic network, never through a relay. Browsers have none.

Wrong codes are limited per address (10 per 15 minutes; an IPv6 /64 counts as
one address). They never cancel a code that is waiting to be used, so a
stranger cannot block a real join. Every 20 failures write a
`JOIN_ATTEMPTS_FAILED` audit entry, at most once per 15 minutes.

Admins list and revoke computers with `GET /api/admin/devices` and
`DELETE /api/admin/devices/:id`. Revoking signs out every session on that
computer and closes its event streams.

## Join links, for a computer away from the clinic

`nalamdesk://join/1/<host>/<server key>/<one-time key>`
(`src/shared/join-link.ts`): the clinic's name on the relay, the whole SHA-256
of the server's public key, and the private half of a key made for this link.
It lasts 15 minutes, works once, and only its holder can complete the TLS
connection that redeems it. The server stores the one-time key's hash
(`issueJoinLink` in `src/server/network.ts`). Through the relay, the client
calls `POST /api/devices/join { link: true, publicKey }` with a new key of its
own, which the server records for that computer. Short codes are refused
through the relay; they keep working on the clinic network.
`nalamdesk-server join-link [--name <computer>]` issues one; there is no screen
for it yet.

## Remote access

Off until an admin turns it on. Then computers that joined this server can
reach it from anywhere, through a relay
([protocol](remote-access-relay.md)). The clinic changes nothing on its router.

```
nalamdesk-server remote-access on <relay address> [--move]
nalamdesk-server remote-access status
nalamdesk-server remote-access off
```

A running server applies each within a few seconds. `status` shows the name the
relay gives the clinic, which a relay with an approved list needs from you.
There is no screen for it yet. NalamDesk runs no public relay yet.

- The settings are in `remote-access.json` in the data directory, not in the
  database, so a backup restored elsewhere starts with remote access off. A
  restore on the same computer turns it off too.
- The relay lets one installation hold a clinic's name. On a computer that
  replaces another, turn remote access on with `--move`. Computers registered
  after the restored backup was made connect once on the clinic network first.
- A copy of the whole data directory, such as a cloned virtual machine, is the
  same installation to the relay. Never run two copies at once: they would keep
  taking the name from each other.
- The server ends the visitor's TLS itself (`src/server/remote/`), with a
  certificate and key of their own, TLS 1.3 only.
- A visitor proves the key of a joined computer, or of a waiting join link,
  within 10 seconds, or the connection closes before any HTTP. Every request
  must then come from that computer: its device credential is refused over
  another computer's connection. A computer with no key of its own cannot
  connect; it gets one the next time it starts on the clinic network.
- A removed computer is refused at once and disconnected within seconds.
- A server we host (`NALAMDESK_HOSTED=1`) and the public demo have none.

## Relay connections

Connections that arrive through the relay are marked on the socket with
`markRelayConnection` (`src/server/client-origin.ts`), with the hash of the key
the visitor proved. Read the visitor through `clientOrigin(request)`, never
`request.ip`: forwarded headers are ignored on marked sockets, they never count
as local for `STRICT_ADMIN_IP`, and the address appears as `relay:<address>`
because only the relay vouches for it. Failed sign-ins through the relay are
limited per joined computer.

## Sessions

- `POST /api/auth/login { username, password }` (with the device header)
  returns `{ token, refreshToken, expiresIn, user }`. The access token lasts
  15 minutes and is bound to the session and computer.
- `POST /api/auth/refresh { refreshToken }` returns a new pair. Refresh
  tokens rotate: replaying an old one ends the session, so clients must not
  refresh concurrently. Sessions end after 12 hours idle or 24 hours total.
  Role changes and deactivation apply at the next refresh.
- `POST /api/auth/logout` ends the session.
- The signing key is kept in the vault (`server_secrets`), so restarts do not
  sign anyone out.
- Sign-in failures are limited per address (30 per 15 minutes), and a
  username locks after 5 failures for 1 minute, doubling to 15 minutes.
  A locked or limited sign-in gets `429` with `Retry-After`.
- Sign-in, failures, lockouts, joins, revocations and every audited API call
  record the computer (`audit_logs.device_id`).

## Live events

`GET /api/events` (signed in) is a Server-Sent Events stream. Each event names
a topic (`queue`, `appointments`, `bookings`, `abdm.inbox`, `patients`,
`billing`, `clinical`, `settings`, `users`, `data`) and the method that
caused it, never the data: clients refetch through the API, which applies
RBAC. Send `Last-Event-ID` to replay missed events; `event: resync` means
refetch everything. Browsers' `EventSource` cannot send headers, so clients
read the stream with `fetch`.

## Protocol handshake

Clients send `X-NalamDesk-Protocol: <n>`. Every API response carries the
server's `X-NalamDesk-Protocol` and `X-NalamDesk-Server-Version`. The server
accepts its own protocol and the previous one; otherwise it answers `426`
with `{ error, upgrade: 'client' | 'server', protocol, minProtocol }`.
`GET /api/server/hello` returns the same details without signing in.

## Single-PC and the in-app LAN server

The desktop app's built-in server keeps working as before (HTTP, no join
codes, 12-hour tokens) until client mode lands (#194). It already uses the
vault signing key and server sessions.
