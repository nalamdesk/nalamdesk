# ABDM sandbox links

Last checked: 25 December 2026. Most ABDM and NHA hosts answer only from India; from elsewhere expect HTTP 403 or 404.

This repository is public. Do not add client IDs, secrets, facility IDs, ticket numbers, ticket contents or ABHA addresses here.

## Portals

| What | Link | Use it for |
|---|---|---|
| NHA developer sandbox | <https://sandbox.nha.gov.in/> | Front page for the HIE-CM, UHI and NHCX sandboxes |
| ABDM sandbox portal | <https://sbxai.abdm.gov.in/> | Our application, client ID and secret, callback URL |
| Sign in | <https://sbxai.abdm.gov.in/accounts/login/> | |
| Create an account | <https://sbxai.abdm.gov.in/accounts/signup/> | Apply for sandbox access |

## Support

| What | Link |
|---|---|
| Raise a ticket (recommended by ABDM) | <https://sandboxsupport.abdm.gov.in/open.php> |
| Our tickets | <https://sandboxsupport.abdm.gov.in/tickets.php> |
| Create a support account | <https://sandboxsupport.abdm.gov.in/account.php?do=create> |
| Support channels | <https://docs.abdm.gov.in/docs/support> |
| Integration support email | integration.support@nha.gov.in |
| General email and toll-free number | abdm@nha.gov.in, 1800-11-4477 |
| Developer forum (did not load when checked) | <https://devforum.abdm.gov.in/> |

## Registries (HFR and HPR)

| What | Link |
|---|---|
| NHPR sandbox: register and view the test facility (HFR) and professional (HPR) | <https://hspsbx.abdm.gov.in/nhpr/v4/home> |
| Sandbox HFR dashboard | <https://hspsbx.abdm.gov.in/nhpr/v4/hfr/dashboard?pageNo=0> |
| NHPR API base (sandbox) | `https://apihspsbx.abdm.gov.in/v4/int/` |
| HFR guide | <https://docs.abdm.gov.in/docs/hiecm/v3/registries/nhpr/hfr> |
| HPR guide | <https://docs.abdm.gov.in/docs/hiecm/v3/registries/nhpr/hpr> |

## ABHA and PHR (patient side)

| What | Link |
|---|---|
| ABHA sandbox website: create or sign in to a test ABHA number | <https://abhasbx.abdm.gov.in/abha/v3> |
| PHR sandbox web app: test ABHA address (`@sbx`) | <https://phrsbx.abdm.gov.in/phr/v3/> |
| PHR sandbox Android app, "ABHA Sbx" (APK, not on the Play Store) | <https://cdn.nha.ohc.network/abha-phr-sbx.apk> |
| PHR guide (milestone P1) | <https://docs.abdm.gov.in/docs/hiecm/v3/milestones/p1> |
| Scan and share QR for a counter (sandbox) | `https://phrsbx.abdm.gov.in/share-profile?hip-id=<HIP_ID>&counter-id=<COUNTER_ID>` |

Use test data only in the PHR apps, never real health records.

## API hosts

| What | Sandbox |
|---|---|
| Gateway, including the session call (send `X-CM-ID: sbx`) | `https://dev.abdm.gov.in` |
| ABHA service | `https://abhasbx.abdm.gov.in/abha/api/v3/` |

## Documentation

| What | Link |
|---|---|
| Developer portal (HIE-CM) | <https://docs.abdm.gov.in/docs/hiecm/v3> |
| API reference | <https://docs.abdm.gov.in/docs/hiecm/v3/api> |
| Getting sandbox credentials | <https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/sandbox> |
| Milestones | [M1](https://docs.abdm.gov.in/docs/hiecm/v3/milestones/m1), [M2](https://docs.abdm.gov.in/docs/hiecm/v3/milestones/m2), [M3](https://docs.abdm.gov.in/docs/hiecm/v3/milestones/m3), [M4](https://docs.abdm.gov.in/docs/hiecm/v3/milestones/m4) |
| Test cases | [M1](https://docs.abdm.gov.in/docs/hiecm/v3/resources/test-cases/m1), [M2](https://docs.abdm.gov.in/docs/hiecm/v3/resources/test-cases/m2), [M3](https://docs.abdm.gov.in/docs/hiecm/v3/resources/test-cases/m3), [M4](https://docs.abdm.gov.in/docs/hiecm/v3/resources/test-cases/m4), [PHR](https://docs.abdm.gov.in/docs/hiecm/v3/resources/test-cases/phr) |
| Going live | <https://docs.abdm.gov.in/docs/hiecm/v3/getting-started/going-live> |
| Troubleshooting | <https://docs.abdm.gov.in/docs/hiecm/v3/troubleshooting> |
| FHIR profiles (NRCeS) | <https://nrces.in/ndhm/fhir/r4/> |
| Older sandbox documentation site | <https://sandbox.abdm.gov.in/sandbox/v3/new-documentation> |

## Our own sandbox

| What | Link |
|---|---|
| Sandbox relay | <https://abdm-sandbox.cloud.nalamdesk.com> |

How the relay works: [architecture/cloud-relay.md](architecture/cloud-relay.md).

## Linking the test facility to our client ID

Written on 12 December 2026. The HFR facility was still waiting for NHA's verification on 27 December, so linking is not done.

The callback URL can only be set after a facility is linked: ABDM creates our bridge (its record for our client ID) on the first link. In production there is no test facility; the first real clinic's facility creates the bridge.

The test facility was registered in HFR as Private, Clinic / Dispensary, Modern Medicine, General OPD, eSigned with Aadhaar, with "I don't want to show my details to public" chosen.

Linkage API, with a gateway session token as Bearer: `POST https://apihspsbx.abdm.gov.in/v4/int/v1/bridges/MutipleHRPAddUpdateServices`

```json
{
  "facilityId": "<HFR facility id>",
  "facilityName": "<facility name exactly as registered>",
  "HRP": [
    { "bridgeId": "<client id>", "hipName": "NalamDesk Test", "type": "HIP", "active": true },
    { "bridgeId": "<client id>", "hipName": "NalamDesk Test", "type": "HIU", "active": true }
  ]
}
```

`hipName` is 15 characters or fewer, with no special characters. On 12 December this answered `not registered with role HFR`, because our client ID does not have that role. Two ways round it:

- Once the facility is verified, its facility manager links the software from the HFR portal by entering our client ID. No API role is needed.
- Or ask the ABDM sandbox team to enable the HFR role on our client ID, then call the API again.

Then set and check the callback URL:

```text
PATCH https://dev.abdm.gov.in/api/hiecm/gateway/v3/bridge/url
{ "url": "https://abdm-sandbox.cloud.nalamdesk.com" }

GET https://dev.abdm.gov.in/api/hiecm/gateway/v3/bridge-services
-> bridge.url is our URL, bridge.active is true, services holds the facility with HIP and HIU
```

## Production counterparts, for reference

| What | Link |
|---|---|
| ABHA | <https://abha.abdm.gov.in/> |
| NHPR (HPR and HFR) | <https://nhpr.abdm.gov.in/> |
| HFR | <https://facility.abdm.gov.in/> |
| Grievance portal | <https://grievance.abdm.gov.in/> |
