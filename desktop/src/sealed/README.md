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
| `offline/` | Saving while the service cannot be reached, and joining those saves later |
| `worker/` | Runs the device off the page's thread; stand-ins for the few Node modules the records code imports |
| `app/` | The page to start, join or recover a clinic, and to add and remove devices |
| `check/` | The page for the go or no-go check on real phones and browsers |
| `tools/` | Makes a made-up two-year clinic for that check, and sign-up invitations |
| `testing/` | Runs the existing database specs on that engine, and builds made-up clinics |

`npm run test:browser-engine` runs the main specs with every in-memory database
on the browser engine. Specs that share a database file between connections
stay on Node's engine, because a browser's database is one file with one user.

## The screens

`app/` is what comes before anyone is signed in, at `/app.html`: signing in on
a new device, setting an organisation up, its recovery codes, and coming back
with one. From there a device goes to NalamDesk's own screens (`screens/`),
where Settings → Devices lists the organisation's devices, allows a new one,
makes new recovery codes and downloads the organisation's own copy.

An administrator can give each device a name. Names are kept in the records, so
the service does not see them.

What a browser keeps is encrypted under a key it will not hand to a page. The
browser writes that key to its own files (Chromium does, in the clear), so it
does not protect the records from whoever can copy those files or use that
browser. A device needs an encrypted disk and a screen lock.

## Staff

The first administrator is made at sign-up and adds the rest. Each device checks
passwords against its own copy of the records and applies the server's rule for
what a role may do. Because every device holds every record, the app keeps these
rules and the service cannot. An administrator gives someone who forgot their
password a temporary one. An administrator who forgot theirs replaces it with
a recovery code.

## Trying it, with made-up records only

    npm run build:sealed
    npm run sealed:check-clinic -- --data /tmp/journal --origin http://localhost:3900
    NALAMDESK_SEALED_RECORDS=1 NALAMDESK_SEALED_DATA=/tmp/journal \
        NALAMDESK_SEALED_WEB=dist/sealed-web npm run sealed:journal

Open one of the printed links, which go to the check page (`/check.html`), or go
to `/app.html` (the bare address leads there) and start an empty organisation
with an invitation (see below). A browser opens sealed records only over HTTPS
or on `localhost`, so a phone needs the journal behind a TLS proxy. Making the
two-year clinic takes a few minutes; `--patients` and `--visits` make it
smaller. `npm run e2e:sealed` runs the page in Chromium, Firefox and WebKit.

WebKit on Linux (GNOME Web, and the build Playwright tests with) crashes on a
save of more than 64 KB, such as the demo data: its library, libgcrypt, cannot
sign a longer message with Ed25519. Safari uses Apple's own library instead.

The hosted trial for made-up data is described in
`docs/architecture/clinic-hosting.md` (its image is `packaging/sealed/Dockerfile`).
The hosted service writes each save to S3 before it confirms it
(`NALAMDESK_SEALED_BUCKET`; without it, as above, the disk is all there is).

The service limits each clinic's space (`NALAMDESK_SEALED_CLINIC_BYTES`, 1 GB)
and requests a minute (`NALAMDESK_SEALED_CLINIC_REQUESTS`, 3000), and answers
`/healthz` while it can write. The space limit is on saves: the two copies of
the records kept for a clinic come on top, at most 1 GB of parts between them.

## The database on a device

A browser keeps the database as a file of its own (`engine/disk-file.ts` on the
origin private file system, `device/browser-disks.ts`) and reads pages as the
screens need them, so a large organisation does not have to fit in memory. Each
page is sealed on its own (ChaCha20-Poly1305) under a random key of that copy,
and the key is kept sealed with the organisation's. Saves are written to a log
first, every 50 saves or 4 MB, so a crash at any point leaves a copy that is
whole; the saves since are replayed from the ones the device keeps. A page that
cannot be read makes the next opening fetch the records again.

Where the browser has no such files (some private windows) or the device has no
room, the database is held in memory and a sealed copy kept in IndexedDB. The
clinic computer always holds it in memory. With 256,000 visits
(343 MB) in Chromium, opening again takes 0.2 s and 190 MB, against 1.3 s and
860 MB in memory. The first screen that goes through every visit then takes
about 2 s more, once.

The screens ask the browser to keep this storage (`navigator.storage.persist`).
Firefox asks the person; Chrome and Safari decide by themselves, and may say no.
A browser that clears it takes the device's keys too, so the device has to be
allowed in again, and then fetches the records.

## Copies of the records, in parts

Every 500 saves a device gives the service a fresh copy, so that a new device
does not start from the first save. The copy goes in blocks of 1 MB, each
packed and sealed on its own (`shared/sealed/parts.ts`), and only the blocks the
service lacks are sent. A new device writes them to its disk as they arrive, and
one that was away fetches only those that differ from its own. With 343 MB of
records, a new device in Chromium opens in 5 s with 300 MB of memory at most.

The first page shows how much has arrived. A lost connection is waited for, and
a page closed half way goes on from the blocks already on its disk: each is
opened and named again before it is trusted.

A block is named by a keyed hash of what is in it, under a key made from the
organisation's, and the list of names is covered by the signature on the copy.
So the service cannot swap, drop or repeat a block, or tell what is in one. For
the outside review: it can tell which blocks stayed the same between two copies
under one organisation key, and so roughly where in the file saves landed.

Copies made before there were parts, and the first one from signing up, are
whole and still open. A page from before is not offered a copy in parts, and
goes on from the saves. The service lets go of a part a day after the last copy
or device that needed it. The records may grow to 2 GB, of which no more than
343 MB has been tried. The organisation's own downloaded copy is still made in
memory.

## Clearing old saves

A save is cleared away once both copies the service keeps are whole and cover
it, at least 1,000 saves are newer, and it is a week old (`CLEARING` in
`journal.ts`). What stays is its step in the history, 33 bytes, so that a device
can still check a history that runs past it, and every save that changes the
list of devices. A device that was away past the cleared ones is told so (410),
takes the newest copy and goes on from there. Clearing happens when a copy
arrives.

For the outside review: the service cannot read a copy, so it cannot tell a good
one from a broken one that a faulty device signed. S3 keeps what was cleared for
7 days more.

## Adding and removing devices

The list of devices is part of the history: a save signed by an approved device
adds or removes one, and the service and every device follow it from there.
`SealedDevice.addDevice` takes the new device's two public keys and returns what
its join code must carry.

A removed device is refused from its next request on, and the same save moves
the clinic to a new key, sealed separately to each device that stays. What a
browser had already fetched stays on it, but shut (next section). The clinic
computer keeps its whole key, and can still open its copy without internet.

A service working with the removed device could keep the removal from a device
that has not seen it. That device would go on saving under the old key, which
the removed one holds: it could read those saves and put forged ones among them.
Nothing here prevents that. To show it, each device that follows a removal saves
a hash of the new key and its own id (`keyHeld`), which neither the service nor
the removed device can make, and Settings → Devices marks every device that has
not. A device that is only switched off is marked too. A device that recovers
with a code after every other was lost has no device to compare with.

## The key to a device's copy, in two halves

What opens the records in a browser (the join code, and the key that later
clinic keys are sealed to) is locked with a key that nobody keeps whole
(`device/split.ts`, `device/identity.ts`). The browser has one half. The service
gives the other each time the pages open (`GET …/half`), and stops once the
device is removed. The page joins them in memory.

- The service's half opens nothing alone, and the browser's never leaves it, so
  the service still cannot read anything.
- The service works its half out from one secret and the device's public keys
  (`.half-key` in the data folder), and keeps none. The secret is copied and
  restored with everything else there. **Without it no browser opens its copy**,
  and only a recovery code lets anyone back in. It is made once and never
  changed or removed. With a copy in S3 it is there before a device is given a
  half, and the service does not start when the disk and S3 hold different ones.
- A device the service does not know, because its journal was restored from an
  older copy, is still given its half: it has entries to give back. It must sign
  with the keys that the half is worked out from, so it is of use to no other.
  The half also depends on the organisation, so a removed device cannot get its
  own by naming another. An organisation that was erased gives none: every
  browser's copy of it is shut.
- A browser from before this is split the next time it opens with the service in
  reach. Until then, and in what the browser has not yet cleared from its files,
  the whole is there as before.
- This does not take back what was seen, copied or exported while the device was
  allowed, nor shut a page that is held open without the service.
- A build that opens without internet keeps the service's half for three days.

For the outside review: whoever copies the files of a browser **and** has the
service's half (a dishonest service) has what the browser has.

## Devices nobody opens

Each device notes, once a day, that it had the records open
(`device/device-use.ts`). One that has not for 30 days, counting only days on
which some device did, is removed when an administrator is next signed in on
another. A closed organisation loses none, and the device in use is never
removed. The notes are in the records, so the service has no say in it. A phone that wakes to answer ABDM counts as
in use.

## Allowing a new device without a code

Each organisation has a 12-digit Organisation ID, given by the service. A new
device asks with that ID. Both it and an approved device then show a number,
and on Allow the approved one adds it and sends it the join code, sealed to the
new device (`shared/sealed/join.ts`, `device/join.ts`). The new device keeps
what it was sent only once someone there has also said the numbers match. The
join code holds the organisation's keys. The service holds such
requests in memory for ten minutes, at most ten per organisation and three from
one address, and learns no username or password.

For the outside review: a dishonest service could answer a new device itself
and put it in an empty organisation of its own making, unless someone notices
that its number is on no administrator's screen before pressing that the
numbers match. It could not read the real one. And someone who
knows an Organisation ID and asks from several addresses can fill its waiting
list, which keeps new devices out until those requests end.

## Signing up and the recovery codes

`signUp` in `device/sign-up.ts` starts a clinic from its first device: the
device makes the clinic key and empty records, and the service is sent only
public keys, a sealed snapshot and a sealed recovery. Signing up needs an
invitation, which works once:

    npm run sealed:invite -- --data /tmp/journal

`signUp` returns five recovery codes to save. Each stands for one more device
on the clinic's list, whose private keys the service keeps sealed under that
code, so it is handed every new clinic key and stays good after removals.
`recover` uses one to approve a new device. Whoever holds a code has the whole
clinic, and nobody can make new ones for a clinic that loses every code and its
last device.

A code works once. After it has brought a device back, or replaced an
administrator's password, its recovery device is removed like any other, so the
clinic moves to a new key and that code opens nothing saved from then on. This
relies on the service deleting what it filed under the code: whoever kept both
the code and an older copy of that can still open what was saved before. The
device that
used it does this, and tries again at its next opening if the service could not
be reached. The clinic's last code is kept: removing it would leave nothing to
open the records with. It is the apps that end a used code, not the service.
The service can see that one was used: the device fetches what was filed under
it, and the next device is added in the name of that code's recovery device.

Two things for the outside review. A recovering device has seen none of the
history, so the service could show it an older one and it would not know. And a
service working with a removed device could show a device the history from
before the removal (below).

An administrator can replace the codes, with their password. Five new ones are
filed first, and the old recovery devices are removed after.

## Export and restore

Nobody else can read the records, so the clinic keeps its own copies. An
administrator can export the whole database as a `.ndexport` file, sealed under
a password chosen then, and download the access log as a CSV file. The file is a
copy of what that device holds, so a device that is behind makes an old one.

"Start a clinic from an export file" takes such a file and a fresh invitation.
It makes a new clinic with the file's records and staff accounts, new keys and
new recovery codes. The old clinic, if it is still there, is left as it was, and
the two go their own ways. Records written by a newer NalamDesk are refused.
These files are not the desktop app's `.ndbackup` files, and neither opens the
other.

## The desktop app

    npm run build:main && npm run build:sealed
    NALAMDESK_SEALED_RECORDS=1 NALAMDESK_SEALED_SERVICE=http://localhost:3900 node scripts/run-electron.js

The app then opens only the sealed records, as one more device. It serves the
pages it was built with from its own address and passes their requests to the
service, so the service cannot change the code on that computer.

A test build, or a source run that has built the pages, also offers this on the
first setup screen: "Connect this computer to it", under the question about a
hosted organisation. It takes the service's address, checks that `/healthz`
answers, keeps only the address (`hosted-organisation.json`) and restarts. The
computer then asks to join like any other device. "Stop using this hosted
organisation on this computer", on the sign-in page, forgets the address and
what the window had kept, and returns to the first screen. A computer that
already has its own records or has joined a server is not offered it.

A test build (the release workflow's "Test build", which stays a draft) carries
the pages too. The app installed from it starts as usual, and is switched by the
same two variables, for example on a Mac:

    NALAMDESK_SEALED_RECORDS=1 NALAMDESK_SEALED_SERVICE=https://... \
        /Applications/NalamDesk.app/Contents/MacOS/NalamDesk

A public release does not carry the pages, and the switch does nothing in it.

## Updates

The service serves the page, so a reload brings the newest code. The records are
one database that every device shares, so the first device to open them on newer
code migrates them, as one save. A device still on older code stops as soon as
that save reaches it and asks to be reloaded; it saves nothing in between. New
code does not open older records without the internet, since it could not store
the migration.

A migration therefore has to fit in one save (32 MB sealed), and it runs on
whichever device gets there first, so it may rely only on what is in the records.

## The check code

Each device can show the number of its last save and twelve digits made from the
history up to it. Two devices at the same number show the same digits unless the
service has shown them different histories. A device that stays at a lower number
is being held back, or has not been online.

## The clinic's screens

A member device opens NalamDesk's own screens at `/screens/`. Their requests are
answered in the records worker (`device/screens-api.ts`) with the signed-in
person's role, so nothing they ask leaves the device; only sealed saves do.
Sign-in, staff accounts, passwords, the records methods, ABDM and online
booking work, with nothing to install. Screens that need a server of
their own (joining computers, backups, server updates) say they are not
available yet.

## ABDM and online booking from a browser

Any open page of an approved device does the organisation's cloud work
(`sealed/cloud/clinic-cloud.ts`, started by `worker/browser-cloud.ts`): one
NalamDesk Cloud link per paired facility, as on a server, run in the records
worker. The build takes the addresses from `NALAMDESK_RELAY_URL` and
`NALAMDESK_BOOKING_API_URL` (`abdm-sandbox.`, `book-sandbox.` or this computer
only, for now). Without one, the screens do not offer what needs it. The
service must be started with the same two, since its page headers let the
records worker, and nothing else, call them.

- The pairing's two private keys are in the shared records, encrypted like
  everything else, so a pairing outlives the device that made it. Our servers
  cannot read them, and every approved device can. A device that was removed
  knew them: the next device to look replaces the signing key, so the removed
  one can no longer call the relay (`cloud/key-epoch.ts`). The sealing key
  stays the same until the facility is paired again. For the outside review: a
  removed device could still open mail sealed to it, if someone handed it over.
- Each page looks at the mailbox every 30 seconds. Two pages may take the same
  item; the save that records it counts once, and the other leaves it for two
  minutes, so that the one that took it can answer. While every page is closed,
  mail waits (48 hours at the relay), unless a device was asked to wake for it
  (below).
- What a browser cannot do itself goes through the relay already encrypted:
  records for another hospital are sealed here with Fidelius and passed on by
  `POST /hip/deliver`, and Aadhaar and mobile numbers are encrypted with ABDM's
  key.
- The code a linking patient is read is worked out from the sealing key and the
  request, so every device shows the same one and none is stored.
- Records from other hospitals are asked for and read on any device (below).

`e2e-sealed/browser-cloud.spec.ts` pairs, takes a booking and reads another
hospital's record this way in real browsers.

### Answering while every page is closed

A device can be told to, under Settings, Devices. It is off until then, and
offered only once a facility is paired. The relay then wakes that browser with
an empty push for each item of mail (`cloud/relay/README.md`, Waking phones),
and its service worker (`app/sw.ts`) opens the records, answers the mail and
closes them again (`worker/answer.ts`), in 25 seconds at most.

- The keys are the ones the device holds already, and what is woken is our own
  code on that device. Neither the relay nor the push service learns more than
  that there is mail, which the relay stored and cannot read.
- One worker holds the records at a time (`worker/hold.ts`). If a page has them
  open, the page is told to look at once. A page that opens meanwhile waits for
  the woken one, which is done in a moment.
- A service worker cannot open the records' files at once, nor write to them. It
  reads them piece by piece as SQLite asks (`laterDisks`), holding 96 MB at
  most, and keeps what it saves as entries, which a page writes to its files the
  next time one opens. What needs more than that is left for a page.
- Browsers ask that a push be shown. The notice says that a request was
  answered, or waits, and nothing about a patient.
- A phone that was removed finds that out when it is woken, and stops.
- A push reaches a phone that is on and online; a computer's browser must also
  be running, if only in the background. The desktop app is not woken.

## Records from other hospitals

They never enter the shared records, whose old saves are kept for good, because
a patient can take the consent back (`cloud/outside-records.ts`). Each consent
artefact has a file under a random key of its own, and an index holds those keys
and the key pair of each request still open. Every change writes a new file
under a new key; dropping a key forgets its file. Files go when the consent ends
or is revoked, at its erase date, after 30 days, or when staff clear them. The
shared records hold the consent, its status, the hospital and the dates, and no
clinical content. A medicine a clinician imports becomes part of the clinic's own
chart.

In browsers the files are on our service (`/v1/clinics/:clinic/files`), sealed,
and any approved device may write and remove them, unlike saves. The index is
sealed under a key derived from the clinic key, and again after a device is
removed. A device writes the index only over the one it read, so two that take
the same page of records at once keep it once. The files are left out of the
service's backups. A device that is behind the one that wrote a file catches up
before it judges whether the consent has ended.

For the outside review: the service sees how many files there are, their sizes
and when they change. A dishonest one could keep old files and an old index, or
offer them again. It cannot open them, and a device checks the consent in the
shared records before showing anything; but a clinic key taken from a device
would open what the service kept.

## The clinic computer's device (optional)

For ABDM and online booking to go on while every page is closed, an
organisation can choose a clinic computer. Browsers then leave the cloud work
to it. It runs a second device: the connector, in the desktop app's main
process, on Node. It has its own name (`connector-xxxxxx`) and keys, is
approved and removed like any device, and keeps its identity, wrapped by the
keychain, and its sealed copy as files (`node/`). A file cut short by a crash
is fetched again. `npm run build:sealed` bundles it into
`dist/sealed-connector/`, which `main/sealed/connector.ts` loads.

An administrator chooses the clinic computer on that computer, in Settings:
the app makes the connector's keys, the records worker approves them like any
device's, and the choice is saved in the records (`screens/clinic-computer.ts`).
The page can only ask the app to make a join request, take a join code, report
where things stand, or stop. The app opens the connector when it starts, and
deletes its files once it is removed from the clinic.

## Calls to the connector

A phone asks the connector for what needs its outside connections with a call:
one request and one reply, passed on by the journal service, which holds them
in memory only and can read neither (`shared/sealed/calls.ts`). The request is
sealed to the connector's X25519 key and signed by the sender; the reply is
sealed under a key that only that request carried. The connector runs a call
once, only if a current device signed it, it names this connector, it is at
most 60 seconds old and it was made after the connector started. Each side
catches up to the other's last save, so a call sees what was just entered and
its result shows at once. Neither side sends a call twice.

## The connector's cloud work

While the records name it as the clinic computer, the connector keeps one
NalamDesk Cloud link per paired facility, as a server does
(`sealed/node/connector-cloud.ts`, around the module above). It reads pairing rows from a copy in
memory and saves them through the journal. The `cloud*` methods of a server
(pairing, listing, times, the mailbox, accepting and declining a booking) run
on it: a device asks with a call, and the person's role is checked on that
device and again on the connector, and both note a refusal. A booking request
is saved and only then acknowledged; its row, keyed by the booking reference,
is what keeps it from being applied twice. A save that fails leaves the request
in the mailbox, and the connector fetches it again within seconds. The request
lists are read from each device's own records.

It also runs ABDM's identity calls (creating and verifying an ABHA, the card,
the connection test), so codes under way and patients' own tokens stay in its
memory. Aadhaar numbers and OTPs travel only in sealed calls. A profile shared
at the counter is applied in one save with a note of the item and nothing of
what it carried, and the gateway is answered after that save counts. The item
stays in the mailbox until the gateway has taken the answer, or it has been
tried five times. Linking and sending records run there too, with the code a
linking patient is read and the gateway's link tokens in its memory only;
records are pushed to public HTTPS addresses.

Records from other hospitals are kept on the clinic computer only, in its
`outside/` folder, with the index wrapped by the keychain
(`sealed/node/outside-folder.ts`). Those that browsers kept before it was chosen
are removed, and its own when it stops being the clinic computer; staff can fetch
them again while the consent lasts. A push that arrives before ABDM has
confirmed its request waits in the mailbox. The connection's state is the
connector's to say; the ABDM settings are read from each device's records.

The connector accepts only the sandbox relay
and booking addresses (`abdm-sandbox.`, `book-sandbox.` or this computer), and
takes them from the environment of a source run.

While this computer is a clinic computer, closing the window leaves an icon in
the tray, the computer is kept from sleeping and an installed app starts at
login (Windows and macOS). The mailbox is looked at every 30 seconds while the
doorbell is not connected, and at once after a sleep. A connector on older code
than the records asks an installed app to look for an update. Installers do not
carry the sealed pages yet, so the last two apply once they do.

`e2e-sealed/booking.spec.ts` books online against a made-up cloud
(`sealed/testing/fake-cloud.ts`) and accepts on a second browser.

A call names who is acting, and the connector takes the sending device's word
for it: every approved device holds the clinic key and can already write any
record, roles included. Roles are kept by the app on each device, not by
cryptography, which the outside security review must weigh.

## A service restored from an older copy

With the copy in S3 written as each save arrives, a new server has every save
that was confirmed. A disk restored from a snapshot, or a service run without
S3, can still be behind. A device that has saves it lacks gives them back when it next connects, and the service
checks each one as it did the first time: who signed it, and that it follows
the one before. A device keeps the last 200 saves for this, even after folding
them into its own snapshot.

It cannot be given back once another device has saved on the older copy. The
device that had seen further then stops, and says why. So after a restore, open
the clinic first on the device that was used last. A recovery code made in the
lost hour does not open anything; make another. For the outside review: a
device removed in the lost hour can save again until another device gives the
removal back.

## Saving without internet (off)

Built only with `NALAMDESK_SEALED_OFFLINE=1 npm run build:sealed`, and to stay
off until the outside review has covered it. A device that cannot reach the
service goes on with the day's work (`SAVES_APART` in `device/staff.ts`); staff
accounts, devices, settings and the rest still need the service.

- Each device reserves ids ahead, and apart from the service numbers tokens,
  bills, receipts and care references in its own series (`offline/ids.ts`).
- Each save made apart is sealed with the clinic key and kept on the device
  before the screen hears that it is saved (`offline/waiting.ts`).
- When the service answers, the device catches up and lays the waiting saves on
  top (`offline/join.ts`). A save that no longer fits is not forced in: it is
  listed under Needs a look on `/app.html`, for someone to enter again.
- The service worker (`app/sw.ts`) then also keeps the built files, never the
  records, so that the pages open without the service.

The service and the saved format are the same as without it. The clinic computer
of the desktop app does not save apart.

## Not built yet

`e2e-sealed/all-screens.spec.ts` walks the screens that do work.
The check page acts as made-up staff and checks no role. The check page's join
code and device keys are made by its tool, which real clinics must never use.
No real patient data before an outside security review.
The ABDM flows have not been run against ABDM's sandbox from a sealed clinic.
Before it is switched on, the terms and privacy policy must describe sealed
hosting; they do not yet.
