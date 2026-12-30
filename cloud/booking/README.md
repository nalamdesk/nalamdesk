# Online booking (NalamBook)

NalamBook, "by NalamDesk", is the patient-facing name of this site; clinics keep using NalamDesk.

The public booking stack from the cloud relay plan (Milestone G, iteration 3: #156, #157, #158).
Patients find a clinic, pick a time or ask for a call back, and send their name, phone and
reason. The browser seals those details to the clinic's X25519 key before anything leaves the
device, so the cloud only ever stores ciphertext, for at most 48 hours, in the shared mailbox.

| Folder | What it is |
| --- | --- |
| `api/` | Hono app for a Lambda Web Function: directory, slots, `POST /api/book`, status, signed clinic routes. |
| `web/` | React + Vite + Tailwind site, served from S3 through CloudFront. Design rules in `web/DESIGN.md`. |
| `infra/` | CDK app (ap-south-1): site bucket, CloudFront on `book.<zone>`, the API Web Function, DynamoDB tables. |
| `places/` | States, districts, taluks and PIN codes, used by the API and the site. Rebuild with `scripts/places.py`. |
| `scripts/deploy.sh` | Creates the phone pepper once, tests and builds, deploys. |

Shared resources come from `cloud/core` (#153) through Parameter Store, under
`/nalamdesk/<stage>/core/`: the hosted zone, the `book` certificate and the versioned code bucket.
The names are mirrored in `infra/lib/contract.ts`. The site is `book.<zone>` in production and
`book-sandbox.<zone>` in sandbox.

The desktop side lives in `desktop/src/main/booking/BookingInboxService.ts` (#158).

## API

| Route | Caller | Notes |
| --- | --- | --- |
| `GET /api/clinics` | Public | Listed clinics with their public details, Online/Offline, sealing key and next open times. Cached 30 s at CloudFront. |
| `GET /api/clinics/:slug` | Public | One clinic by its page address (or ID). `404 unknown_clinic` if it is not taking requests. |
| `GET /api/slots/:clinicId` | Public | Open slots for the next 14 days (IST). Cached 30 s. |
| `POST /api/book` | Public | `{clinicId, ref, slotId \| null, phoneDigest, sealed, sealedTo}`. `sealedTo` is the key the browser sealed to: a stale one gets `409 clinic_key_changed` with the current key, and a listing whose computer was replaced gets `503 clinic_unavailable` until the new one lists the clinic again. Conditional slot hold, sealed item to the mailbox, doorbell. Rate-limited at the edge. |
| `POST /api/booking/:ref/cancel` | Public | `{sealed, sealedTo, phoneDigest}`: with the number the visit was booked with (`403 wrong_phone`; `429 too_many_tries` after 10 tries), a note only the clinic can open goes to its mailbox, then the visit reads `Cancelled` and its time is free again. The clinic's computer checks the number in the note too. Safe to repeat. |
| `GET /api/booking/:ref` | Public | `Requested`, `Accepted`, `Declined` or `Cancelled`, the clinic's public details, the time asked for or confirmed, and when it was sent and answered. No patient details. |
| `PUT/DELETE /api/clinic/listing` | Paired desktop | Signed (`cloud/shared`, audience `booking`). Turns the listing on with name, city, specialty and sealing key, and optionally `slug`, `doctor`, `address`, `phone` and weekly `hours`, or off. Returns the slug (`409 slug_taken`, `409 slug_limit`). |
| `PUT/GET /api/clinic/slots` | Paired desktop | Signed. Replaces open slots on given dates; held and booked slots stay. |
| `POST /api/clinic/bookings/:ref/decision` | Paired desktop | Signed. `accepted` books the slot, or the `visit` time the clinic gives instead (`409 slot_taken`, `409 slot_lost`); `declined` releases it. `replaces` names the visit this one is instead of, which is cancelled once this one is accepted. |

### Directory

Clinics that take calls, not online bookings. Anyone can send one in; it shows once staff have
checked it. `<area>` is `all`, `s<state code>` or `d<district code>` (LGD codes, as in `places/`).

| Route | Caller | Notes |
| --- | --- | --- |
| `GET /api/directory/:area` | Public | Published listings, and `more` when there are too many to send. Cached 30 s. |
| `GET /api/listings/:id` | Public | One published listing. |
| `POST /api/listings` | Public | A clinic to check: its public details, the sender's mobile and whether they work there. |
| `POST /api/listings/:id/claim` | Public | `{name, role, phone}`. Staff call the clinic's listed number to confirm. |
| `POST /api/listings/:id/report` | Public | `{reason, note?}`: a mistake, a closed clinic, or a request to remove it. |
| `GET /api/review/config`, `POST /api/review/token` | `/review` | Staff sign-in with the ops user pool (PKCE, TOTP). |
| `GET /api/review/queue`, `GET /api/review/listings/:area` | Staff | What is waiting, and what is published. |
| `PUT/DELETE /api/review/listings/:id` | Staff | Publish or correct; reject or take down. |
| `POST /api/review/entries/:id/close` | Staff | Ends a report or claim. `{confirmed: true}` marks the clinic claimed. |

Staff routes need the `ops` group, with the token in `x-ops-token` (CloudFront replaces
`Authorization`). The public `POST`s have daily limits, per address and in all (see Daily limits).
The review page is `/review` on the site.

**What the cloud keeps.** Clinics (public details, page addresses, public key, presence), slots
(date, time, state, the holding reference) and a status record per request (reference, clinic,
slot, status, confirmed time, and a keyed hash of a browser-side phone digest, kept for a
confirmed visit so only that number can cancel it, and dropped on a decline or a cancellation).
No patient name. The record lasts 48 hours, or until the day after a confirmed visit (at
most 90 days). The sealed request itself goes to the shared 48-hour mailbox. For the directory:
each listing's public details, and, until staff act on it, the sender's mobile number and the name,
role and number on a claim.

**Page addresses.** A clinic's page is `/<slug>`. A slug belongs to the clinic that first claims
it, up to 5 per clinic, so printed links keep working.

**Phone limit.** At most 2 open requests per phone per clinic. The browser sends
`SHA-256("nalamdesk-booking-phone-v1|" + number)`; the API stores only an HMAC of that under a
pepper from Parameter Store (`/nalamdesk/<stage>/booking/phone-pepper`). A ten-digit number space is small, so this is a rate-limit key, not
a secret, and a scripted client can send random digests. The CloudFront rate rule is the
backstop.

**Concurrency.** A slot hold is a DynamoDB conditional update (`available`, or `held` with a
lapsed hold), so of two concurrent bookings for one slot exactly one wins; the other gets `409
slot_taken`.

## Sealing format

Identical to `cloud/relay/src/seal.ts`: X25519 with a fresh ephemeral key, HKDF-SHA256
(`nalamdesk-mailbox-v1`), AES-256-GCM, associated data `nalamdesk-mailbox-v1|<clinic ID>|booking-request`.
The browser uses WebCrypto X25519 and falls back to `@noble/curves` for the key agreement on
browsers without it (smaller than libsodium; HKDF and AES-GCM stay in WebCrypto). The sealed
payload is `{v: 1, ref, clinicId, slotId, slot, name, phone, reason, sentAt}`.

## Site hardening

Hashed, immutable assets; Subresource Integrity on every script and stylesheet (`vite.config.ts`);
self-hosted fonts; CSP `default-src 'none'` with only `'self'` sources (`infra/lib/booking-stack.ts`);
HSTS, `X-Frame-Options: DENY`, no referrer. The patient still trusts the JavaScript NalamDesk
serves; these make silent tampering hard, not impossible.

### Patient login

Optional: booking works without it. Signing in with Google, or with a code sent to the phone, opens a
session, and visits are kept for that account until it is deleted.

| Route | Notes |
| --- | --- |
| `GET /api/login/options` | `{google?: clientId, nonce?, phone?: channel}`: the ways to sign in that are set up. With Google, sets the `__Host-nb_nonce` cookie, a secret whose SHA-256 is the nonce. |
| `POST /api/login/google` | `{credential, refs?}`. `credential` is Google's ID token, verified here against Google's keys, this site's client ID, the nonce for this browser's cookie and an age of 10 minutes. A token signs in once, and sign-ins per address are capped daily. `refs` brings this device's visits along unless another account holds them. |
| `POST /api/login/code` | `{phone}`, an Indian mobile. 30 s between codes, with daily limits (see Daily limits). |
| `POST /api/login` | `{phone, code, refs?}`. 5 tries per code, which lasts 10 minutes. `refs` brings this device's visits along if they were booked with the number. |
| `GET /api/me` | The kept visits, or `401 logged_out`. |
| `POST /api/logout`, `POST /api/me/delete` | `delete` takes `{confirm: true}` and ends every session for the account. |

Either sign-in sets a `__Host-` HttpOnly, SameSite=Strict cookie for 90 days. The cookie holds a random
token; the table holds only its HMAC, so deleting the row ends the session.

An account has its own random ID. Each way of signing in is a row `HMAC(provider, subject) -> account
ID` (the phone digest, or Google's user ID), so a provider can change without changing the user's ID,
and a second way to sign in can later be linked to the same account. No number, email, Google ID, name
or reason is stored.

Google sign-in is on once the optional Parameter Store parameter `/nalamdesk/<stage>/booking/google`
holds `{"clientId": "…apps.googleusercontent.com"}`: the client of a Google OAuth web application
whose authorized JavaScript origin is this site. There is no client secret. The API reads the setting
when it starts.

Codes go on WhatsApp (`api/src/whatsapp.ts`, through AWS End User Messaging Social), and login is
on only once the optional Parameter Store parameter `/nalamdesk/<stage>/booking/whatsapp` holds
`{"phoneNumberId": "phone-number-id-…", "template": "<name>", "language": "en_US"}`. Before that,
link the WhatsApp Business account and its number in the AWS console (same account and Region),
and have Meta approve an authentication template with a copy-code button. The API reads the
setting when it starts.

SMS is off until the sender is registered for India (DLT). `api/src/sms.ts` (Amazon SNS) is kept
for then; it is used only if `LOGIN_SMS=sns` is set and the role may `sns:Publish`, neither of
which the stack does now.

### Daily limits

The public actions that cost money or fill the review queue are capped per day. The code has
fallback values only (`api/src/limits.ts`). A deployment sets its own in the optional Parameter
Store parameter `/nalamdesk/<stage>/booking/limits`, a `String` holding JSON with any of
`codesPerNumber`, `codesPerAddress`, `codes`, `signInsPerAddress`, `listingsPerAddress` and `listings`. Do not commit
the values. The API reads the parameter when it starts, so a change takes effect on the next
deploy or cold start.

## Deploy notes

CI deploys NalamBook with the rest of NalamDesk Cloud in the `Deploy Cloud` workflow, on the
stages that list `booking` in `cloud/config/test.json` or `prod.json`, with temporary AWS credentials: sandbox on
every merge that touches `cloud/booking`, production by hand. The setup
(including creating the phone pepper once per stage) is in
[docs/architecture/cloud-relay.md](../../docs/architecture/cloud-relay.md).
`scripts/deploy.sh` remains for a deploy by hand.

The API puts each sealed request in the Core mailbox and rings the clinic's doorbell
(`cloud/shared`, #155); until the Core names reach it, `api/src/server.ts` serves a 503 holding app
whose `/api/health` names what is missing. A paired desktop signs its calls (#154) and
`BookingInboxService` uses the X25519 key created at pairing.

The hosted app's pages call `/api/clinic/*` from a browser, signed like a desktop's calls. `webOrigins` in
`cloud/config` names the addresses whose pages may read the answers (`WEB_ORIGINS`).

**CloudFront rate rule.** The Free flat-rate plan includes WAF rate limiting but is not set
through CloudFormation. After the first deploy, subscribe the distribution to the Free plan and
add one rate-based rule: path is exactly `/api/book`, 10 requests per IP per 5 minutes, block. Do
not match on the prefix: `/api/booking/:ref` is read every 30 seconds by a patient waiting for an
answer, and a prefix rule would block them.

**To confirm on the first deploy** (the Web Function CloudFormation resources are new): the
`IamAuth` and `HomeRegion` values, the `nodejs24.x` runtime string, the execution role's trust
principal, and that a CloudFront origin access control of type `lambda` can sign requests to a Web
Function endpoint. The relay stack (`cloud/relay/infra`) makes the same assumptions and the API is
bundled the same way: one CommonJS `index.js` that listens on `AWS_LAMBDA_HTTP_ENDPOINT`.

## Commands

```sh
cd api && npm install && npm test && npm run dev   # in-memory API on :8787 with two sample clinics
cd web && npm install && npm test && npm run dev   # site on :5173, proxies /api to :8787
cd web && npm run lint:design                       # Impeccable anti-pattern scan
cd infra && npm install && npm test && npx cdk synth -c zoneName=example.in   # needs api/node_modules
scripts/deploy.sh <zone> [sandbox|production]       # after cloud/core; needs AWS credentials
```
