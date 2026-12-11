# ABDM sandbox setup

How NalamDesk is wired to the ABDM sandbox, what was registered where, and
what is still open. No secret goes in this file: credentials live only in
AWS Parameter Store.

Last updated: 2026-12-12 (issue #152).

## Status

| Piece | State |
| --- | --- |
| Sandbox Client ID and secret | Issued by ABDM, stored in Parameter Store, gateway session returns 200 |
| Relay at `https://abdm-sandbox.cloud.nalamdesk.com` | Deployed, `/health` ok |
| M1 (ABHA) calls | Request shapes accepted live; OTP run with a real phone still to do |
| HFR test facility | `IN3310002481` "Nalamdesk Test Facility", submitted for verification |
| Facility linked to our Client ID (bridge) | **Blocked**: ABDM answers `2500 Bridge id ... not registered with role HFR` |
| Callback URL registered | **Blocked** on the link above: `PATCH bridge/url` answers `ABDM-1001 No data found` |

M1 does not need the callback URL. M2 and M3 do.

## How the pieces relate

- **Client ID** (ours, one per environment): who NalamDesk is to the gateway.
- **Bridge** (ours): ABDM's record for our Client ID. It holds our **callback
  URL** and the list of facilities we serve. ABDM creates it the first time a
  facility is linked to the Client ID, so the callback URL can only be set after
  that.
- **HFR facility ID** (one per clinic): each clinic's own ID. Each clinic is
  linked to our one bridge as a HIP and HIU service. Callbacks for every clinic
  arrive at the same URL, and the clinic is named in `X-HIP-ID` / `X-HIU-ID`.

In production there is no test facility: the first real clinic's facility ID
creates the bridge, the callback URL is set once, and every later clinic is
only linked.

## Where things are

| What | Where |
| --- | --- |
| Gateway | `https://dev.abdm.gov.in/api/hiecm`, `X-CM-ID: sbx` |
| ABHA APIs | `https://abhasbx.abdm.gov.in/abha/api` |
| Facility and professional registry (HPR / HFR) | `https://hspsbx.abdm.gov.in/nhpr/v4/login` |
| Bridge linkage API | `POST https://apihspsbx.abdm.gov.in/v4/int/v1/bridges/MutipleHRPAddUpdateServices` |
| Client ID | Parameter Store `/nalamdesk/sandbox/relay/abdm-client-id` (String), ap-south-1 |
| Client secret | Parameter Store `/nalamdesk/sandbox/relay/abdm-client-secret` (SecureString), ap-south-1 |
| HFR registration declaration (PDF) | Google Drive, nalamdesk.com, folder "ABDM Sandbox" |

Parameter Store is used instead of Secrets Manager because the relay already
reads it with a 5 minute cache and a SecureString is KMS encrypted at rest.
Rotate with `aws ssm put-parameter --overwrite`.

All ABDM hosts are geo-blocked outside India (CloudFront 403). Probe them from
ap-south-1, not from a laptop or CI runner abroad.

## What was done, in order

1. ABDM issued sandbox credentials. The "username" is the Client ID, the
   password is the client secret. There is no separate app ID.
2. Client ID and secret put in Parameter Store with the helper script, never
   pasted in chat or committed.
3. Live probes from a temporary Lambda in ap-south-1 (`nalamdesk-abdm-smoke`):
   session, ABHA public key, ABHA search, enrolment OTP, login OTP, PHR login.
   Findings fixed in #257 and recorded in `ABDM_V3_GAP_REPORT.md`.
4. HPR: Sankara created a Healthcare Professional ID with Aadhaar OTP on the
   sandbox portal and chose the Facility Manager role. Sandbox does not require
   being a doctor.
5. HFR: registered "Nalamdesk Test Facility" (Private, Clinic / Dispensary,
   Modern Medicine, General OPD, Tenkasi, Tamil Nadu), eSigned with Aadhaar.
   Facility ID `IN3310002481`.
6. Tried linking the facility to the Client ID as HIP and HIU with hipName
   `NalamDesk Test` (15 characters or fewer, no special characters). Refused
   with `not registered with role HFR`.

## Linking a facility (the open step)

Body for the linkage API, with a gateway session token as Bearer:

```json
{
  "facilityId": "IN3310002481",
  "facilityName": "Nalamdesk Test Facility",
  "HRP": [
    { "bridgeId": "<client id>", "hipName": "NalamDesk Test", "type": "HIP", "active": true },
    { "bridgeId": "<client id>", "hipName": "NalamDesk Test", "type": "HIU", "active": true }
  ]
}
```

The API needs the HFR role on our Client ID, which we do not have. Two ways
past it:

- Once the facility is verified, the facility manager links the software from
  the HFR portal (software / bridge linkage on the facility), entering our
  Client ID. No API role needed.
- Or ask the ABDM sandbox team to enable the HFR role on our Client ID, then
  retry the API call.

Then:

```text
PATCH https://dev.abdm.gov.in/api/hiecm/gateway/v3/bridge/url
{ "url": "https://abdm-sandbox.cloud.nalamdesk.com" }

GET https://dev.abdm.gov.in/api/hiecm/gateway/v3/bridge-services
-> bridge.url is our URL, bridge.active true, services holds IN3310002481 with HIP and HIU
```

## Temporary AWS resources to clean up

- Lambda `nalamdesk-abdm-smoke` and role `nalamdesk-abdm-smoke` (ap-south-1),
  kept on purpose for sandbox probing.
- IAM user `nalamdesk-claude-overnight`, policy expires on its own; delete the
  user with the cleanup line in `grant-claude-overnight.sh`.
- IAM role `nalamdesk-claude-setup`: remove with `revoke-claude-access.sh`.
