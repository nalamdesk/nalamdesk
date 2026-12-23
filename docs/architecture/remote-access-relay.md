# Remote access: relay protocol (version 1)

How a NalamDesk Server behind a clinic's router is reached through a relay.
Anyone can run a relay; anything that follows this page is compatible. The
relay carries sealed bytes: TLS runs from the app to the NalamDesk Server, and
the relay never holds a key that could open it.

The relay is in [`remote-relay/`](../../remote-relay/) and the connector in
[`desktop/src/server/remote/`](../../desktop/src/server/remote/). This page is
what both are written against.

## Parts

- **Connector:** part of NalamDesk Server. It opens one SSH connection out to
  the relay and keeps it open. The clinic changes nothing on its router.
- **Relay:** a public server. It accepts connectors over SSH and visitors over
  TLS, on one port (443 by default).
- **Visitor:** the NalamDesk app on a computer outside the clinic.

## Relay address

A clinic sets one value:

```
<domain>[:<port>]#<host key>[,<next host key>]
```

`<domain>` is where the connector connects, and the parent of every clinic's
name. `<host key>` is the SHA-256 of the relay's SSH host public key (the SSH
wire-format blob), base64url without padding (43 characters). The port is 443
when left out. Example: `relay.example.org#<43 characters>`.

The relay needs DNS records for `<domain>` and `*.<domain>`. The connector
refuses a relay whose host key matches neither. Host keys are `ssh-ed25519`.

The second key is for changing the relay's host key without cutting clinics
off: clinics add the new key to their address first, the relay then switches to
it, and the old one is dropped from addresses afterwards. The relay uses one
key at a time.

## Clinic names

The clinic's SSH key is `ssh-ed25519`; no other type is accepted. Its name is:

```
label = base32(first 16 bytes of SHA-256("nalamdesk-relay-name:v1:" || public key))
name  = label "." domain
```

- `public key` is the raw 32-byte Ed25519 key, not the SSH wire format.
- `base32` is RFC 4648, lower case, without padding: 26 characters.
- Names are compared in lower case, and a trailing dot is ignored.

The name follows from the key, so nobody else can claim it and the relay needs
no list of names. 128 bits make a second key with the same label impractical.

## Telling the two protocols apart

Connectors and visitors use the same port. Both speak first. The relay reads
the first bytes of a connection:

- `SSH-` starts an SSH connection from a connector. The connector sends its
  identification line without waiting for the relay's.
- `0x16` starts a TLS record from a visitor.
- Anything else, or nothing within 10 seconds, closes the connection.

## Connector

1. SSH transport (RFC 4253), checking the host key.
2. `publickey` authentication (RFC 4252) with the clinic's key. The relay
   derives the label from the key that signed.
3. The **user name is the installation ID**: 32 lower-case hex characters,
   made at random when remote access is turned on. It is kept outside the
   database, so a restored backup does not carry it.
4. A `tcpip-forward` request (RFC 4254 section 7.1) with the clinic's label as
   the bind address and 443 as the port. The relay accepts no other address or
   port.
5. For each visitor the relay opens a `forwarded-tcpip` channel: connected
   address = the label, port 443, originator = the visitor's address and port.
   The first bytes on the channel are the visitor's ClientHello, unchanged.

The connector accepts channels only for its own label. It treats every one as
remote, whatever the originator says, and records the address as reported by
the relay.

It reconnects by itself after 1 second, doubling to at most 60 seconds, with
random jitter. The relay sends an SSH keepalive every 30 seconds and drops a
connector after 3 go unanswered. The connector does the same.

## One installation per name

A backup restored on another computer holds the same key. So that a test
restore cannot take over a working clinic:

- The relay remembers, for each label, the installation ID that last forwarded
  it, across restarts. It forgets a label unused for 180 days, and keeps at
  most 10,000, dropping the least recently seen. A label is remembered only
  once it may forward, so on an approved list only approved ones are. On a
  relay open to any key, enough new keys can push a clinic's name out, after
  which another computer holding the same clinic key could take it without
  confirming.
- The same ID may connect again; its new connection replaces the old one.
- Another ID is refused while the remembered one is connected, and after it
  leaves.
- When an admin confirms on the new computer that it replaces the old one, the
  connector sends the user name `<installation ID>+move`. The relay then closes
  the old connection and remembers the new ID. Confirmation protects against
  mistakes: whoever holds the key could always do this.
- The connector sends `+move` only until the relay has accepted its forward
  once, so that the computer it replaced cannot be pushed out again by habit.

## Why a clinic was refused

A refused clinic is authenticated, but its `tcpip-forward` request fails. The
connector may then run the SSH command `status` (a `session` channel with an
`exec` request). The relay writes one line and exits:

| Line | Meaning |
|---|---|
| `ok` | Forwarding is allowed |
| `not-approved` | This relay serves only clinics its operator approved |
| `other-installation` | Another installation holds the name |

No other command, shell, subsystem or channel type is accepted. At most two
sessions are open on a connection at once.

## Visitors

The relay reads the TLS ClientHello (RFC 8446 section 4.1.2), takes the host
name from the `server_name` extension (RFC 6066 section 3), and does not
otherwise answer the handshake.

- The name must be exactly `label.domain` of a connected clinic.
- No server name, another name, or a clinic that is not connected: the
  connection is closed without a reply.
- The ClientHello must arrive within 10 seconds, be at most 16 KiB and span at
  most 16 TLS records.
- The clinic's server closes a visitor that has not finished TLS, with its key,
  within 10 seconds of the channel opening, so that strangers cannot hold a
  clinic's places.

Then bytes are copied both ways until either side closes. A side that reads
slowly makes the other wait: the relay holds at most about 4 MiB for each
direction of a visitor connection (an SSH channel window is 2 MiB). It also
limits what all connections hold together, closing the fullest ones first.

## Limits

Defaults; a relay operator may change them.

| Limit | Default |
|---|---|
| Visitor connections for one clinic at once | 128 |
| Visitor connections from one address at once | 64 |
| Connector connections from one address at once | 32 |
| All connections at once | 4096 |
| Connections that have not finished SSH authentication or sent their ClientHello | 64, and 8 from one address |
| Time to finish SSH authentication | 10 seconds |
| Visitor connection with no bytes either way | closed after 10 minutes |
| Visitor connection holding bytes that nobody takes | closed after 60 seconds |
| Bytes waiting in all connections together | 128 MiB |

One address means one IPv4 address or one IPv6 /64. When the places for
connections that have not said who they are fill up, the oldest is closed to
make room. A connection the relay has ended is cut if it stays open with
nothing left to deliver.

## Approving clinics

A relay either serves any key or a list of approved labels. NalamDesk's own
relay starts with an approved list. A clinic that replaces its keys gets a new label: the
operator takes the old one off the list, or whoever holds the old key can still
connect under it. A list that cannot be read leaves the last one in force. A clinic taken off the list is disconnected
within seconds.

## What the relay keeps

For each clinic: its label, installation ID, connection times and bytes
carried. Visitor addresses are held in memory for the limits and are not
logged. It sees no records, passwords or certificate keys: all
of those travel inside the visitor's TLS.

## What the relay cannot be trusted with

The relay chooses where bytes go and reports visitor addresses, so neither is
proof of anything. The app checks the server's key, and the server checks the
computer's key, inside TLS 1.3 between the two of them. A dishonest relay can
cut connections and see who connects when and how much data moves, and no
more.
