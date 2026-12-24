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
| `tools/` | Makes a made-up two-year clinic for that check |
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

## Not built yet

The recovery code, clinic sign-up, the screens that show and scan join codes,
sign-in and staff roles (the check page acts as made-up staff and no role is
checked), the check code, moving between app versions, saving without internet,
ABDM and booking. The join code and the devices' keys are made by the tool
above, which real clinics must never use. No real patient data before an
outside security review.
