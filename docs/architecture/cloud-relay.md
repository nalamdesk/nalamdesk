# NalamDesk Cloud relay: design and deployment

The relay is the one NalamDesk service that ABDM talks to. It holds the
vendor Client ID and secret, forwards signed calls from clinic desktops to
the ABDM gateway, and seals every callback to the clinic's own key before it
is stored. It never sees clinic data in the clear and keeps nothing beyond a
48-hour mailbox of sealed items. Code: [`cloud/relay`](../../cloud/relay/README.md)
(routes, pairing, sealing format) and [`cloud/core`](../../cloud/core/README.md)
(shared tables, auth, DNS). Issues #153 to #160.

## Goals and limits

- **Zero knowledge.** Callbacks and HIU data pushes are sealed (X25519,
  HKDF-SHA256, AES-256-GCM) to the clinic's sealing key on arrival. Only the
  paired desktop can open them. Logs hold metadata only.
- **No ABDM secret on clinic computers.** Desktops sign each request with a
  per-install Ed25519 key; the relay adds the gateway token.
- **One active desktop per clinic**, bound to its HFR ID, approved by
  NalamDesk staff (pairing, below).
- **Small and cheap.** One Lambda Web Function, DynamoDB on demand, a
  $10 monthly budget alarm. Region ap-south-1 (data stays in India); only
  certificates live in us-east-1 because CloudFront requires it.
- **Out of scope:** storing records, analytics, any path not on the
  allowlist (`src/allowlist.ts`).

## Components

```mermaid
flowchart LR
    subgraph Clinic["Clinic computer"]
        D["NalamDesk desktop<br/>or Server<br/>(Ed25519 + X25519 keys)"]
    end

    subgraph AWS_IN["AWS ap-south-1"]
        CF["CloudFront<br/>abdm[-sandbox].&lt;zone&gt;<br/>sets x-nd-viewer-ip"]
        WF["Lambda Web Function<br/>nalamdesk-abdm-relay-&lt;stage&gt;<br/>(Hono app)"]
        SSM[("Parameter Store<br/>client ID, secret, pepper")]
        DDB[("DynamoDB<br/>devices, pairing, nonces,<br/>clinic IDs, mailbox")]
        S3[("S3 mailbox bucket<br/>items over 300 KB, 2 days")]
        IOT["IoT Core<br/>doorbell topic per clinic"]
        COG["Cognito ops pool<br/>TOTP MFA"]
    end

    subgraph AWS_US["AWS us-east-1"]
        ACM["ACM certificate<br/>+ Route 53 zone"]
    end

    ABDM["ABDM gateway<br/>and ABHA"]
    HIP["Other HIPs<br/>(data push)"]
    OPS["NalamDesk staff<br/>ops console"]

    D -- "signed HTTPS" --> CF
    ABDM -- "callbacks (JWT)" --> CF
    HIP -- "Fidelius ciphertext" --> CF
    OPS -- "Cognito token" --> CF
    CF -- "SigV4 (origin access control)" --> WF
    ACM -. "TLS" .- CF
    WF -- "vendor token" --> ABDM
    WF --> SSM
    WF --> DDB
    WF --> S3
    WF -- "empty ring" --> IOT
    IOT -- "MQTT, own topic only" --> D
    OPS -. "sign-in" .- COG
```

| Piece | Why it is there |
| --- | --- |
| CloudFront | The public name and TLS. Its viewer function stamps the client IP for rate limits, and origin access control signs every request, so nothing but this distribution can call the function. |
| Lambda Web Function | The relay app (`src/server.ts`). Two environments and 64 concurrent requests each, because ABDM never resends a dropped callback. Until every adapter is wired it serves a 503 holding app (`src/bootstrap.ts`). |
| Parameter Store | The vendor credentials and the pairing-code pepper, as SecureStrings made by hand (CloudFormation cannot create them). |
| DynamoDB (Core) | Devices and their keys, pairing requests (24 h TTL), nonces (5 min TTL), the clinic ID per HFR ID, and the mailbox (48 h TTL). |
| IoT Core (Core) | The doorbell: an empty message on `nalamdesk/<stage>/clinic/<clinicId>/mail`. Each desktop has its own certificate from its own CSR and can only subscribe to its clinic's topic. |
| Cognito (Core) | Staff sign-in for the ops console, `ops` group, no self sign-up. |

## Request flows

### A desktop calls ABDM

```mermaid
sequenceDiagram
    participant D as Desktop
    participant R as Relay
    participant G as ABDM gateway
    D->>R: GET/POST /abdm/... signed (device ID, timestamp, nonce)
    R->>R: check signature, 60 s clock window, nonce, rate limit
    R->>R: X-HIP-ID is this device's facility, path is allowlisted
    R->>G: same request + Authorization, X-CM-ID, X-HIP-ID
    G-->>R: response
    R-->>D: streamed back unchanged
```

### ABDM answers later (callback)

```mermaid
sequenceDiagram
    participant G as ABDM gateway
    participant R as Relay
    participant M as Mailbox (DynamoDB / S3)
    participant B as IoT doorbell
    participant D as Desktop
    G->>R: POST /api/v3/... with gateway JWT
    R->>R: verify JWT against the gateway's keys, facility linked
    R->>R: seal headers + body to the clinic's X25519 key
    R->>M: store sealed item
    R-->>G: 202 (only after the store succeeded)
    R->>B: empty ring on the clinic's topic
    B-->>D: ring
    D->>R: GET /inbox (signed)
    R-->>D: sealed items, oldest first
    D->>D: open with the clinic's private key
    D->>R: POST /inbox/ack (deletes them)
```

The desktop also fetches on connect and every 30 minutes, so a lost or
forged ring costs one fetch at most.

### Pairing a clinic

```mermaid
sequenceDiagram
    participant D as Desktop
    participant R as Relay
    participant S as Staff (ops console)
    D->>R: POST /pairing/request (HFR ID, keys, signed by the new key)
    S->>R: approve in /ops/ after checking HFR and linking the bridge
    R-->>S: 8-character code, 15 minutes
    S-->>D: code read to the clinic contact registered in HFR
    D->>R: POST /pairing/activate (code, signed by the same key)
    R-->>D: device ID, clinic ID, HIU data push URL
```

Details (rate limits, retries, revocation, key rotation):
[`cloud/relay/README.md`](../../cloud/relay/README.md#pairing).

## Stages

| Stage | Bridge URL | NalamBook | Deployed by |
| --- | --- | --- | --- |
| `sandbox` | `https://abdm-sandbox.<zone>` | `https://book-sandbox.<zone>` | Every merge to `develop` that touches the cloud code, or a manual run |
| `production` | `https://abdm.<zone>` | `https://book.<zone>` | Every merge to `master` that touches the cloud code, or a manual run from `master` |

Each stage has its own stacks (`NalamdeskCoreEdge-<stage>`,
`NalamdeskCore-<stage>`, `NalamdeskRelay-<stage>`, `NalamdeskBooking-<stage>`;
production's are named as under [Production names](#production-names)),
its own parameters under
`/nalamdesk/<stage>/` and its own GitHub environment and AWS role.

## Branches

```
feature branch ──PR──▶ develop ──PR──▶ master
                       deploys         deploys
                       sandbox         production
```

Work goes into `develop` by pull request. `master` changes only by a pull
request from `develop` (its ruleset refuses direct pushes, and the
`promotion` check refuses any other branch), and merging that pull request is
the approval to deploy production. Merge it with a merge commit, not a squash,
so `develop` and `master` keep one history. Releases are built from `master`
and push only their tag. The test clinic server and release buckets deploy
from `develop`.

## Test and prod settings

`cloud/config/test.json` (the `sandbox` stage) and `cloud/config/prod.json`
hold the zone name, the services, ABDM (its environment and whether it is on),
the gateway issuer, backup auto-approval and the plan default. A `-c` value on
the command line wins. Secrets, the deploy role and the Route 53 zone ID stay in
the GitHub environment.

Test connects to the ABDM sandbox. Production points at ABDM's production
environment (the URLs are in `cloud/relay/src/environments.ts`) with
`enabled: false`, and the app refuses to deploy the relay while it is off. Turn
it on, and add `relay`, only after NHA approves. Clinic hosting (`cloud/clinics`)
has its own settings.

## Deployment pipeline

[`.github/workflows/deploy-cloud.yml`](../../.github/workflows/deploy-cloud.yml)
deploys with temporary credentials only. GitHub mints an OIDC token for the
job; AWS exchanges it for a one-hour session on a role that trusts only
jobs running in that stage's GitHub environment of this repository. No AWS
key is stored in GitHub.

```mermaid
flowchart TD
    A["Merge to develop or master<br/>(cloud/* changed)"] --> C
    B["Run workflow"] --> C
    C["Check environment settings<br/>(skip with a warning on a merge<br/>if not set up yet)"] --> T["Install, typecheck and test;<br/>build the NalamBook site if the stage runs it"]
    T --> O["configure-aws-credentials<br/>OIDC token → 1-hour STS session<br/>on nalamdesk-github-deploy-&lt;stage&gt;"]
    O --> P["Check the hand-made parameters of<br/>the services the stage runs"]
    P --> K["cdk deploy --all (cloud/)<br/>Core and every listed service"]
    K --> H["Smoke test each service's /health<br/>until 200 (5 minutes)"]
    H --> S["Job summary: their URLs"]

    subgraph IAM["Inside AWS"]
        O -. "sts:AssumeRoleWithWebIdentity" .-> ROLE["GitHub deploy role<br/>can only assume the<br/>CDK bootstrap roles"]
        ROLE -. "sts:AssumeRole" .-> CDKR["cdk-hnb659fds-deploy / file-publishing<br/>(CloudFormation does the work)"]
    end
```

Why this shape:

- **The GitHub role is thin.** It can only assume the CDK bootstrap roles
  and check that the relay parameters exist. CloudFormation acts through the
  bootstrap execution role, which the account admin controls.
- **One app.** `cloud/app.ts` holds Core, the relay, NalamBook and private
  backup, so one `cdk deploy --all` deploys a stage and an unchanged stack is
  a no-op. [`cloud/config/`](../../cloud/config) says what each
  stage runs; Core is always part of it, and the others deploy after it
  because they read its names from Parameter Store. Taking a service off the
  list leaves its stacks as they are. Hosted clinics (`cloud/clinics`) are a
  paid server each and deploy separately.
- **No cancelling.** Deploys of one stage queue; a cancelled CloudFormation
  update would roll back half way.
- **Health is checked, not assumed.** A revision can show Active while the
  app fails to start, and a relay missing an adapter answers 503 naming it.

By hand, with admin credentials:

```sh
cd cloud
npm run install-all && npm ci
npm run deploy -- -c budgetEmail=<email> -c hostedZoneId=<id> [-c stage=production]
```

A stage that runs NalamBook needs its site built first (`cloud/booking/web`,
`npm run build`).

## Production names

| What | Production | Sandbox |
| --- | --- | --- |
| Stacks | `nalamdesk-prod-<service>` | `Nalamdesk<Service>-sandbox` |
| Resources | `nalamdesk-prod-<service>-<resource>` | As first built |
| Tags | `Project`, `Environment`, `Service`, `ManagedBy` | `project`, `stage` |

Bucket names end in the account ID, because they are unique worldwide. The
sandbox keeps its names: renaming a resource replaces it, and its data with it.
Parameter Store paths (`/nalamdesk/<stage>/...`) and MQTT topics are the same
shape on both. New resources use `physicalName` from their package's
`contract.ts`.

## Desktop releases

Release builds stamp the relay address into `build-identity.json`
(`desktop/scripts/stamp-build-identity.js`), and the app reads it through
`getCloudServiceUrl('relay', ...)`. For development, `NALAMDESK_RELAY_URL` in
the environment overrides the stamped value.

The Automated Release workflow and the NalamDesk Server packages take the
cloud addresses from repository variables:

| Build | Variables |
|---|---|
| Public release | `NALAMDESK_RELAY_URL`, `NALAMDESK_BOOKING_API_URL`, `NALAMDESK_BACKUP_API_URL`, `NALAMDESK_BILLING_API_URL` |
| Every other build: **Test build**, pull requests, `master`, the test server | `NALAMDESK_TEST_RELAY_URL` (the sandbox relay when unset), `NALAMDESK_TEST_BOOKING_API_URL`, `NALAMDESK_TEST_BACKUP_API_URL`, `NALAMDESK_TEST_BILLING_API_URL` |

So setting a production address never points a test build at production. A
public release also leaves out any address that is not https or is a test one:
a sandbox, a `test`, `staging` or `dev` host, this computer, a bare IP address,
or anything under the test account's `cloud.nalamdesk.com`
(`desktop/scripts/check-release-addresses.js`). It still builds, with a warning,
without that service.

For a release that is meant to reach the sandbox, tick **Test build** when
running the Automated Release. It stays a draft in `nalamdesk/nalamdesk`, so
that no installed copy updates to it, and its server image is not pushed.

## One-time setup

Sandbox and production each have their own AWS account and their own DNS zone,
so a mistake or a leaked key on the test side cannot reach real clinics' data.
The sandbox uses `cloud.<domain>` and production `app.<domain>`. Do these once
per account, from a computer with admin credentials for it.

1. **Bootstrap CDK** in both regions:
   `npx cdk bootstrap aws://<account>/ap-south-1 aws://<account>/us-east-1`
2. **Create the GitHub deploy roles** from
   [`cloud/deploy/github-deploy-role.yaml`](../../cloud/deploy/github-deploy-role.yaml):
   ```sh
   aws cloudformation deploy --region ap-south-1 --stack-name nalamdesk-github-deploy \
     --template-file cloud/deploy/github-deploy-role.yaml --capabilities CAPABILITY_NAMED_IAM \
     --parameter-overrides GitHubRepo=nalamdesk/nalamdesk Stages=<stage>
   ```
   `<stage>` is `sandbox` or `production`, so the account only gets that stage's
   role (`nalamdesk-github-deploy-sandbox` or `nalamdesk-prod-github-deploy`).
   Add `CreateOidcProvider=false` if the account already has the GitHub
   OIDC provider. The output is the role ARN.
3. **Create the relay parameters** for the account's stage (see
   [`cloud/relay/README.md`](../../cloud/relay/README.md#infrastructure-infra)):
   `abdm-client-id`, `abdm-client-secret`, `pairing-pepper` and `web-acl-arn` (the
   CloudFront Free plan's web ACL) under
   `/nalamdesk/<stage>/relay/`. For NalamBook, create its phone-limit key once
   per stage (never overwrite it; that resets every open-request count):
   ```sh
   aws ssm put-parameter --region ap-south-1 --type SecureString \
     --name /nalamdesk/<stage>/booking/phone-pepper --value "$(openssl rand -base64 48)"
   ```
   Then put the booking distribution on CloudFront's Free flat-rate plan in the
   console and store the web ACL it creates as
   `/nalamdesk/<stage>/booking/web-acl-arn` (a String). A distribution not yet
   on the plan is deployed once with `-c onFlatRatePlan=false` first. The test
   stage stays off the plan: its workflow passes that whenever the parameter is
   missing. The stack sets security
   headers with a CloudFront Function and uses only managed cache and
   origin-request policies, since Free and Pro plans refuse custom ones.
4. **DNS.** If the zone already exists in Route 53, set
   `NALAMDESK_HOSTED_ZONE_ID`. Otherwise the first Core deploy creates it and
   waits on certificate validation until the domain's NS records point at
   it, so make that first deploy by hand or delegate quickly.
5. **GitHub environments** `sandbox` and `production` (Settings →
   Environments), each with:

   | Name | Kind | Value |
   | --- | --- | --- |
   | `AWS_DEPLOY_ROLE_ARN` | secret | That stage's role ARN from step 2 |
   | `NALAMDESK_BUDGET_EMAIL` | secret | Where budget and IoT alarm emails go |
   | `NALAMDESK_HOSTED_ZONE_ID` | variable, optional | Existing Route 53 zone ID |
   | `NALAMDESK_OPS_DOMAIN_PREFIX` | variable, optional | Ops sign-in domain, if `nalamdesk-ops-<stage>` is taken |

   Limit `production` to the `master` branch, and `sandbox` to `develop` and
   `master`.
6. **Repository variables** for the addresses, under [Desktop releases](#desktop-releases).
7. After the first deploy: confirm the SNS email subscription, add staff to
   the ops pool (relay README), and register the bridge URL for the Client ID.
   For NalamBook, subscribe its CloudFront distribution to the Free flat-rate
   plan and add the `/api/book` rate rule (cloud/booking/README.md, Deploy notes).

If the deploy roles were created before NalamBook joined the workflow,
redeploy the template in step 2 so they can check the booking parameter.

## Operating it

- **Logs:** `/aws/lambda/web/nalamdesk-abdm-relay-<stage>`, 30 days, metadata only.
- **Rollback:** re-run the workflow on an earlier commit (Run workflow →
  choose the ref), or revert the merge; each deploy pins the code by S3 version.
- **Rotating vendor credentials:** `aws ssm put-parameter --overwrite`. The
  relay caches them for 5 minutes, so no deploy is needed.
- **Costs:** the Core budget emails at $10 a month.
