# Sealed records (being built, off by default)

A hosted NalamDesk in which our side only stores sealed saves and never holds a
key. Each staff device runs the records code on its own copy of the database.
Nothing in the desktop app, the server or the web app uses this yet.

| Folder | What it holds |
| --- | --- |
| `engine/` | SQLite's browser build, called like `better-sqlite3`, reporting the pages each save wrote |
| `../shared/sealed/` | The sealed save format: envelopes, packed pages, history rules, join codes |
| `../server/sealed-journal/` | The service that orders saves. Does not start unless `NALAMDESK_SEALED_RECORDS=1` |
| `device/` | One staff device: open, save, catch up, keep a sealed local copy |
| `worker/` | Runs the device off the page's thread; stand-ins for the few Node modules the records code imports |
| `check/` | The page for the go or no-go check on real phones and browsers |
| `tools/` | Makes a made-up two-year clinic for that check, and sign-up invitations |
| `testing/` | Runs the existing database specs on that engine, and builds made-up clinics |

`npm run test:browser-engine` runs the main specs with every in-memory database
on the browser engine. Specs that share a database file between connections
stay on Node's engine, because a browser holds its one database in memory.

## Trying it, with made-up records only

    npm run build:sealed
    npm run sealed:check-clinic -- --data /tmp/journal --origin http://localhost:3900
    NALAMDESK_SEALED_RECORDS=1 NALAMDESK_SEALED_DATA=/tmp/journal \
        NALAMDESK_SEALED_WEB=dist/sealed-web npm run sealed:journal

Open one of the printed links. A browser opens sealed records only over HTTPS
or on `localhost`, so a phone needs the journal behind a TLS proxy. Making the
two-year clinic takes a few minutes; `--patients` and `--visits` make it
smaller. `npm run e2e:sealed` runs the page in Chromium, Firefox and WebKit.

## Adding and removing devices

The list of devices is part of the history: a save signed by an approved device
adds or removes one, and the service and every device follow it from there.
`SealedDevice.addDevice` takes the new device's two public keys and returns what
its join code must carry.

A removed device is refused from its next request on, and the same save moves
the clinic to a new key, sealed separately to each device that stays. The
removed device keeps what it had already fetched, and can still open that copy
without internet.

## Signing up and the recovery code

`signUp` in `device/sign-up.ts` starts a clinic from its first device: the
device makes the clinic key and empty records, and the service is sent only
public keys, a sealed snapshot and a sealed recovery. Signing up needs an
invitation, which works once:

    npm run sealed:invite -- --data /tmp/journal

`signUp` returns a recovery code to write down. It stands for one more device on
the clinic's list, whose private keys the service keeps sealed under the code,
so it is handed every new clinic key and stays good after removals. `recover`
uses it to approve a new device. Whoever holds the code has the whole clinic,
and nobody can make a new one for a clinic that loses both the code and its last
device.

Two things for the outside review. A recovering device has seen none of the
history, so the service could show it an older one and it would not know. And a
service working with a removed device could show it the history from before the
removal. The code cannot yet be replaced with a new one.

## The check code

Each device can show the number of its last save and twelve digits made from the
history up to it. Two devices at the same number show the same digits unless the
service has shown them different histories. A device that stays at a lower number
is being held back, or has not been online.

## Not built yet

The screens for all of the above and for showing and scanning join codes,
sign-in and staff roles (the check page acts as made-up staff and no role is
checked), moving between app versions, saving without internet,
ABDM and booking. The check page's join code and device keys are made by its
tool, which real clinics must never use. No real patient data before an outside
security review.
