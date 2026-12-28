# Hosted NalamDesk (container per clinic on EC2)

Clinics can use NalamDesk in a browser with nothing to install. Each clinic
runs the same `nalamdesk-server` Docker image clinics self-host, in its own
container, on a small arm64 EC2 server in Mumbai (ap-south-1). Code:
[`cloud/clinics`](../../cloud/clinics).

```
browser ─ https://<clinic>.clinics[-sandbox].<zone> ─► Caddy (TLS, Let's Encrypt)
                                                          │ one Docker network per clinic
                                                          ▼
                                           nd-<clinic>: nalamdesk-server (NALAMDESK_TLS=proxy)
                                                          │
             data EBS volume /srv/nalamdesk/clinics/<clinic>  (daily snapshots, 7 kept)
             vault key: Parameter Store SecureString → tmpfs at start, never on disk
             backups: the server's daily .ndbackup → S3 every hour
```

It replaced a Lambda MicroVM per clinic, which needed a custom WAL-streaming
agent, a front door and handovers to survive VMs that stop.

## What runs where

| Piece | Where |
| --- | --- |
| Clinic server | Container `nd-<clinic>`, restarted by `nalamdesk-clinic@<clinic>.service`. No published port; only Caddy shares its network. Capped at 512 MB (`CLINIC_MEMORY`), 0.35 vCPU (`clinicCpus`), 256 processes and a 2 GB disk of its own (`clinicDisk`), with a read-only root and no Linux capabilities. |
| HTTPS | Caddy container `nd-caddy`, one site per clinic, certificates from Let's Encrypt. Each site answers 429 past 300 requests in 10 seconds (stock Caddy has no limiter, so `host/caddy.Dockerfile` adds `caddy-ratelimit`). |
| Clinic data | `/srv/nalamdesk/clinics/<clinic>` on its own encrypted gp3 volume. Data Lifecycle Manager snapshots it daily at 02:00 IST and keeps 7. Deleting the stack leaves a final snapshot. |
| Version | Each clinic's own: see [Versions](#versions) and [Upgrading one clinic](#upgrading-one-clinic). |
| Vault key | `/nalamdesk/<stage>/clinics/<clinic>/vault-key` (SecureString). The unit copies it to `/run/nalamdesk/<clinic>/vault.key` (tmpfs, mode 0400) before each start. The host may add a key but never overwrite or delete one. |
| Off-site backups | The server writes an encrypted `.ndbackup` every day; `nalamdesk-offsite.timer` copies new ones hourly to `s3://<bucket>/clinics/<clinic>/`, kept until deleted. The clinic's disk keeps the newest 7, once S3 has them. The bucket is its own stack (`NalamdeskClinicBackups-<stage>`), so deleting a host leaves it. A backup opens only with the clinic's recovery code. |
| Host scripts | `cloud/clinics/host`, put in `s3://<bucket>/host/` by each deploy. The user data never changes, so a deploy never restarts the server. |
| Operator access | Session Manager only. No SSH key, no port 22. Containers cannot reach the instance metadata service, so they cannot use the host's role. |

## What one clinic can take from the others

Memory, CPU, processes, disk and requests are capped per clinic. Still shared:

- **Caddy.** Capped at 0.5 vCPU and 256 MB. A flood is refused per clinic, but
  each TLS connection still costs Caddy some of that.
- **CPU credits.** A t4g.medium earns 24 an hour: 0.4 vCPU sustained for the
  whole host. At 0.35 vCPU one busy clinic alone stays just under that; two
  busy clinics spend credits faster than they are earned, and once they run
  out everything slows to 0.4 vCPU. A sign-in takes about 0.7 s of wall time
  at 0.35 vCPU against 0.3 s at 0.75 (measured on x86).
- **Disk throughput and network.** Not capped.

## Cost

On a t4g.micro (1 GB, swap file added), with the Elastic IP, a 16 GB root and
20 GB data volume, snapshots and S3: about $10 a month, enough for 2 or 3 small
clinics. Change the instance type in place (a stop and start) as clinics grow:
t4g.small holds about 5 or 6 and t4g.medium about 12 to 15, assuming
200 to 250 MB per idle clinic, which still needs measuring. Past that, add a
host (below) rather than a bigger one.

## Deploy

Needs `cloud/core` deployed (it owns the DNS zone) and an AWS session in the
account. Hosts that stay are deployed by hand or with the workflow under
[Offering releases](#offering-releases-and-deadlines); the short-lived test host
below has its own.

```
cd cloud/clinics && npm ci
npx cdk deploy --all -c zoneName=<zone> [-c stage=production] [-c instanceType=t4g.small] \
    [-c serverVersion=v0.0.20] [-c acmeEmail=ops@<zone>]
```

The first boot installs Docker and Caddy, formats and mounts the data volume,
and starts Caddy. `*.clinics-sandbox.<zone>` (`*.clinics.<zone>` in
production) points at the host's Elastic IP. After a later deploy that changes
the host scripts, apply it:

```
npm run clinic -- update-host --stage sandbox
```

It updates the host scripts and Caddy. No clinic restarts or changes version;
a change to what Caddy runs interrupts every clinic for a few seconds, so run it
outside clinic hours.

## Versions

Every clinic runs its own recorded version: the release and the exact image
digest.

- `/nalamdesk/<stage>/clinics/<clinic>/version` in Parameter Store is the
  record. It outlives the host, and it changes before a new version first
  starts, so a backup is never newer than its record.
- `/srv/nalamdesk/versions/<clinic>.env` is the host's copy, which the clinic's
  unit reads after `host.env`. It is outside the clinic's own folder, so its
  container cannot change it, and the unit does not start without it.
- A new clinic starts on `SERVER_IMAGE` (`serverVersion`, or the commit of a
  test host). A restored clinic starts on its record.
- A clinic from before records is recorded at the version it was already
  running, so introducing this upgraded nobody.

`npm run clinic -- list` shows each clinic's release. The public demo has no
record and follows `SERVER_IMAGE`.

## Upgrading one clinic

```
npm run clinic -- upgrade --stage sandbox --clinic sunrise --version v0.0.16 --reason "Ticket 42"
```

Only that clinic is interrupted. The host, one upgrade at a time:

1. **Prepares.** Downloads the image, checks there is disk space, writes a
   backup and copies it to S3. The clinic keeps working, and a failure here
   changes nothing. A clinic that is already down has no new backup; its disk is
   still copied.
2. **Stops and saves.** Disconnects the clinic from Caddy, stops it and copies
   its whole disk (`cp --reflink`: instant on XFS, sharing space until the data
   changes).
3. **Checks offline.** Runs the new version on the clinic's data with no
   network. It must answer `/api/server/hello` with its release.
4. **Starts** it, checks again, then reconnects Caddy.

If step 3 or 4 fails, the saved disk and the previous version are put back, an
email is sent and the clinic's audit log says so. A marker in
`/srv/nalamdesk/upgrades/` lets `nalamdesk-recover.timer` do the same after a
crash or a power cut; until it has, the clinic does not start. What the new
version printed during the check is in `upgrades/<clinic>.check.log`.

The disk and version from before are kept for 7 days:

```
npm run clinic -- go-back --stage sandbox --clinic sunrise --reason "Ticket 42"
```

tries the previous version on the current data, and loses nothing if it can open
it. If it cannot (the newer version changed the database), the clinic stays as
it is, and `--lose-changes` restores the saved disk, **losing everything entered
since the upgrade**. A fixed release is usually the better answer.

Releases up to 0.0.15 answer `unknown` for their own version when packaged, so
for those the check only shows that they answer.

Alerts go to the stack's SNS topic. Give a host an address with
`-c alertEmail=<address>`; AWS sends it one confirmation link to click.

A test host moves its clinics to the commit it was deployed from, so every test
deploy also tries an upgrade.

## What a clinic's admin chooses

**Settings → Server version** shows the release the clinic runs, what is offered
to it, the deadline and how the last change ended. The admin picks **Upgrade
now** or a day and time before the deadline. The clinic server has no access to
Docker, the host or AWS:

- it writes the choice (a release and a time) to `upgrade-request.json` in the
  clinic's own data folder, and to its audit log;
- every minute `nalamdesk-requests.timer` reads those files. A file is ignored
  and removed if it is a link, large, anything but those two fields, or asks for
  a release that is not offered to that clinic or is older than what it runs;
- the host writes what is offered and the last result to
  `/run/nalamdesk/version.json`, which the clinic can only read.

The most a compromised clinic can do is upgrade itself to a release already
offered to it.

## Offering releases and deadlines

A clinic moves only to a release listed in
[`cloud/clinics/releases.json`](../../cloud/clinics/releases.json). The
repository is public, so the file never names a clinic.

```json
{ "releases": [ {
  "version": "v0.0.16",
  "digest": "sha256:<64 hex digits>",
  "notes": "Faster patient search.",
  "security": false,
  "audience": "all",
  "offeredToAll": "2027-01-10"
} ] }
```

- `digest` is what `docker buildx imagetools inspect
  ghcr.io/nalamdesk/nalamdesk-server:v0.0.16` prints as `Digest:`. Hosts run
  those bytes, whatever the tag says later.
- `audience: "test"` offers it to the test host and to the clinics named in
  `TEST_CLINICS` (ours) first. Change it to `"all"` and set `offeredToAll` once
  it has run there.
- **Deadline:** 30 days after `offeredToAll`, or 7 for `security: true`
  (`deadlineDays` can make that shorter). After it, `nalamdesk-deadlines.timer`
  upgrades the clinic at night (02:00 IST), one clinic at a time. One that fails
  is put back, an email is sent, and it is not tried again by itself.
- A new clinic starts on the newest release offered to everyone.

Merging a change to the file runs
`.github/workflows/deploy-clinic-releases.yml`, which writes it to the hosts'
bucket (`NalamdeskClinicReleases-<stage>`) and touches no server. Withdraw a
release by removing it.

The same workflow, run by hand with **host**, creates or updates a host that
stays. It keeps the server's image, zone and size, and reads the repository
variables `NALAMDESK_ZONE_NAME` and `NALAMDESK_TEST_CLINICS`, and the secret
`NALAMDESK_ALERT_EMAIL` (a secret, so that public logs do not show the
address). The test host's deploy uses the secret too.

## Clinics

```
npm run clinic -- add --stage sandbox --clinic sunrise --name "Sunrise Clinic"
npm run clinic -- handoff --stage sandbox --clinic sunrise            # print the sign-in details
npm run clinic -- handoff --stage sandbox --clinic sunrise --delete   # once sent
npm run clinic -- list --stage sandbox
```

`add` creates the vault with a random admin password, stores the key, starts
the clinic, adds its Caddy site and issues a first join code (24 hours). The
admin password, recovery code and join code go to
`/nalamdesk/<stage>/clinics/<clinic>/handoff`, never to command output. Send
them to the clinic's registered contact only, then delete the parameter.
`nalamdesk-host restore` reads the recovery code from it, so keep it for a
clinic you want to restore that way. The
clinic is at `https://<clinic>.clinics-sandbox.<zone>`.

Support, the hosted form of `nalamdesk-server join-code` and `devices`:

```
npm run clinic -- join-code --stage sandbox --clinic sunrise --reason "Ticket 42" [--computer "Front desk"] [--minutes 60]
npm run clinic -- devices   --stage sandbox --clinic sunrise --reason "Ticket 42" list | revoke <id>
```

Each command runs through Session Manager. CloudTrail records who sent it and
the reason (the command comment); the clinic's audit log records the command.
Nothing here reads patient data. Command output, including a join code, stays
in Session Manager's command history, so keep join codes short-lived.

## Sign-up

With `-c signup=manual` (`signup` in `test-run.json`), a clinic asks for itself
at `https://signup.clinics-sandbox.<zone>` (`signup.clinics.<zone>` in
production), and approving the request creates it. First host only.

With a public demo, the page is behind the demo's CloudFront distribution, as a
second name on it: an AWS account has three Free flat-rate plans, and one plan
covers one distribution. A CloudFront Function tells the host which name was
asked for and the visitor's address. Without a public demo the host serves the
page directly, with no CloudFront or WAF in front of it.

1. The clinic fills the form and is sent to a private page. There is no email
   or SMS service yet, so that page is where its sign-in details appear.
2. The alert address (`NALAMDESK_ALERT_EMAIL`) is emailed the request and a
   link with **Approve and set up** and **Reject**. Call the number first.
   Without an alert address, use the CLI:

   ```
   npm run clinic -- signups --stage sandbox list
   npm run clinic -- signups --stage sandbox approve <request>   # or reject
   ```

3. The host creates the clinic as `add` does. The private page then shows the
   link, a join code, the admin password and the recovery code, until the
   clinic says it has saved them or 7 days pass. The handoff parameter is kept,
   as for any clinic, since a restore needs its recovery code.

Each request's page links to a list of everything still waiting, where staff
can reject many at once.

A request nobody answers lapses after 7 days. `-c signup=auto` skips the
approval. `-c signupMaxClinics` (10) is the most clinics the host may have
before sign-up stops creating them.

**With sealed records on** (`"sealed": true`, see below), the page asks about an
organisation instead, and approving creates no server. The host makes an
invitation that works once, and the private page shows it as a link to
`sealed.clinics-sandbox.<zone>`, where the organisation sets itself up on its
own computer: the host never sees a password or a recovery code. The link stays
until they say they have it or 7 days pass; one nobody used is then cancelled.
Sign-up stops when organisations and unused links reach `SIGNUP_MAX_SEALED`
(50). Unused invitations are not copied to S3, so a link does not outlive its
server.

| Piece | Where |
| --- | --- |
| The page | Container `nd-signup` (`host/signup/server.mjs`, on the server image's Node), 128 MB, read-only, on a network with no way out. It holds no AWS access and nothing of any clinic. |
| What it may ask for | It writes requests and button presses into a 4 MB in-memory inbox. `nalamdesk-host signups`, started by each change and every 30 seconds, checks them again and writes what the page may show into an outbox it can only read. |
| Approval | The link's token is an HMAC with a key only the host has, so a taken-over page cannot approve anything it was not given the link to. |
| Floods | 5 requests an hour from one address and 40 from everyone, 50 waiting at most, 10 alert emails an hour, and Caddy answers 429 past 60 requests a minute from one address. Behind CloudFront, the demo's WAF rules also apply, so an address past 1,000 requests in 5 minutes is blocked before it reaches the server. |
| Robots | A field people do not see and, once set up, a Cloudflare Turnstile check, made before a request counts towards the hour's limits. |
| Cost | A request creates nothing. Behind CloudFront's Free plan there are no overage charges. |

### The CAPTCHA

It is off until a Turnstile widget's keys are in Parameter Store. Add a widget
in Managed mode for the page's hostname, then:

```sh
aws ssm put-parameter --region ap-south-1 --type SecureString \
  --name /nalamdesk/<stage>/clinics/signup/turnstile \
  --value '<site key> <secret key>'
```

The host looks every five minutes, tries the secret with Cloudflare first and
leaves the check off if Cloudflare does not know it. Deleting the parameter
turns it off. The page has no way out except to this check, through Caddy. If
the check cannot be made, the request is refused.

What this does not stop: a large flood can still reach the server's own address
through the clinics' links, where only AWS Shield Standard stands in front of
it. Email addresses are not verified.

## Short-lived test host

`.github/workflows/deploy-clinics.yml` creates or removes one, as
`cloud/clinics/test-run.json` says. Merging a change to that file, to the server
(`desktop/`) or to clinic hosting (`cloud/clinics/`) into `develop` deploys it,
updating a running server in place. After `stopAt` such a merge does nothing. A
server removed with the workflow's `down` option comes back on the next such
merge unless `action` in `test-run.json` is `down` too.

- **up:** one server with no Elastic IP, data volume or snapshots. The workflow
  builds the server image for the deployed commit (no release is needed) and
  leaves it in the account's private CDK asset bucket, where only the server
  reads it: a test build is published to no registry. The Caddy image goes to
  GHCR, and its package must be **public**, which an organisation owner sets
  once under Package settings. A server that cannot get an image builds it
  itself, which takes about half an hour on a small machine. It then creates
  each of `demoClinics` or restores it from S3 (at its recorded version). The workflow then floods the first one and times the
  second (`scripts/load-test.mjs`). CPU credits are `standard`, so it never bills for extra CPU.
- **Already up:** a later deploy applies the new host scripts to the running
  server in place (an SSM association runs `host/apply.sh`), moves its clinics to
  the new commit, and with `proveUpgrades` tries the upgrade cases on the two
  demo clinics (`host/prove-upgrades.sh`). The results are in the run's summary.
- **stopAt:** the server backs up every clinic to S3 and terminates itself. Its
  disk and public IP go with it. The workflow refuses `up` after this time, and
  removes the rest of the stack on the dates in its schedule, which move with
  `stopAt`.
- **down:** removes the host now. The backups bucket and the clinics' keys in
  Parameter Store stay, and the next `up` restores from them.

Use made-up patient data only. To sign in, read
`/nalamdesk/sandbox/clinics/<clinic>/handoff` in Parameter Store. For a new
join code, open a Session Manager shell and run
`sudo /opt/nalamdesk-host/nalamdesk-host join-code demo-clinic`.

### Many clinics at once

The **Test host with many clinics** workflow (`clinic-scale-test.yml`, run by
hand) runs `scale-test/run.sh` on the test host that is already up. It gives one
demo clinic two years of made-up records and restores it from S3, then runs
busy clinics beside the host's own, in containers capped like a clinic's, and
reports response times, memory and CPU. The host is not changed and the other
clinics and the public demo are not restarted. Nothing it starts is backed up or
survives the run, and it stops early if the public demo slows down or memory
runs short.

The test image is built with the repository variable
`NALAMDESK_TEST_RELAY_URL` (the sandbox relay when unset), so a test clinic can
pair with that relay for ABDM, and with `NALAMDESK_TEST_BOOKING_API_URL` (the
sandbox booking site when unset) for online booking.

### Sealed records trial

With `"sealed": true` in `test-run.json`, the test host also serves sealed
records (`desktop/src/sealed/README.md`) at
`https://sealed.clinics-sandbox.<zone>/app.html`. They are not reviewed yet, so
this is for **made-up data only**, and the CDK stack refuses it anywhere but the
first sandbox test host.

- One service for every clinic in the trial, in its own container
  (`host/nalamdesk-sealed.service`) with no way out, behind Caddy. It keeps what
  devices send, sealed by them, on a 4 GB filesystem of its own.
- Starting a clinic needs an invitation, which the sign-up page hands out on
  approval (above). The first is in Parameter Store at
  `/nalamdesk/sandbox/clinics/sealed/invite`. More:
  `npm run clinic -- sealed-invite --stage sandbox --reason "..."`, and
  `--cancel <invitation>` takes an unused one back.
- Records from other hospitals are sealed files that the clinic's devices put
  there and remove when the patient's consent ends. They are left out of the
  copies below, so removing one removes it everywhere; if the server is lost,
  staff fetch them again. Large ones arrive through the relay's mailbox bucket,
  which the deploy names to the service (`NALAMDESK_MAILBOX_URL`) so that its
  page headers let the pages read from it.
- Every save, and everything else the service keeps for good, reaches
  `s3://<backups bucket>/sealed/` before a device is told it is saved, so a lost
  server loses nothing that was confirmed. S3 decides which save takes a number
  (`If-None-Match`). While S3 cannot be reached, nothing can be saved.
- The secret behind the devices' half keys (`sealed/.half-key`) is in S3 before
  any device is given a half. The service does not start when S3 cannot be asked
  about it, or holds a different one from the disk.
- The service has no way out of its own. Caddy passes its requests to that
  bucket's `sealed/` and nowhere else (`nd-caddy:8082`), signed with a key for a
  role that reaches only those files. The host renews the key every 15 minutes.
- Limits: 1 GB of saves, 512 MB of such files and 3000 requests a minute for each clinic, and 1200
  requests a minute from one address.
- A clinic that asks to leave is removed with
  `npm run clinic -- sealed-delete --stage sandbox --clinic <number> --reason "..."`.
  Its devices show the number. It goes from the disk at once and from S3, where
  the old versions last 7 days; a production host's disk snapshots also last 7.
  This cannot be undone. Snapshots and recovery codes that the service drops
  leave S3 the same way.
- A new server brings the copy back once. The files that a consent can end are
  not in it.
- A save that two whole copies of the records cover, that has 1,000 newer ones
  and is a week old, is cleared from the disk and S3 (old versions go 7 days
  later). Its step in the history is kept.
- Every five minutes `sealed-check` restarts a service that does not answer and
  sends one alert, also when its disk is 80% full or the key to S3 was not
  renewed.

A deploy to a server that is already there keeps its machine image, and the
workflow stops before changing anything if the server would be replaced.

## Public demo

`-c publicDemo=demo` (`publicDemo` in `test-run.json`) adds a clinic anyone may
try at `https://demo.<zone>`, signed in as a doctor with one button.

| Concern | How |
| --- | --- |
| Surprise data charges | CloudFront in front, on its Free flat-rate plan: no overage charges, and blocked requests do not count. The plan is in the same stack as the distribution (`NalamdeskClinicsDemo-<stage>`, us-east-1). Past 100 GB or 1 million requests a month, repeatedly, AWS may serve it more slowly. |
| Going round CloudFront | Caddy answers 403 unless the request carries the secret CloudFront adds. The host makes it once and keeps it in `/nalamdesk/<stage>/clinics/demo/origin-secret`. |
| Floods | WAF blocks an address past 1,000 requests in 5 minutes; Caddy refuses the demo past 300 in 10 seconds; the container has the same CPU and memory caps as a clinic. |
| Visitors' changes | The data is in memory. The container restarts every hour and builds a fresh made-up clinic. No volume, vault key in Parameter Store or backups. |
| What a visitor can reach | The doctor role only, with no password sign-in, device joining, ABDM gateway, cloud, booking or backups (`NALAMDESK_DEMO`). Its Docker network has no route out. |

It shares the server with the other clinics, which are not behind CloudFront.
Do not put it on a host with real clinics. An AWS account can have three Free
plans.

## More clinics: more hosts

A host is a cell of clinics. For another one:

```
npx cdk deploy --all -c zoneName=<zone> -c host=b
npm run clinic -- add --stage sandbox --host b --clinic lotus --name "Lotus Clinic"
```

Host `b` is a separate stack (`NalamdeskClinics-sandbox-b`) with its own
volume, bucket and IP. `add --host b` writes `lotus.clinics-sandbox.<zone>`
pointing at it, which wins over the first host's wildcard. Pass `--host b` to
every command for its clinics. Clinic links never change when hosts are added.

To move a clinic: stop it on the old host, copy its data folder (or restore its
latest `.ndbackup` with `nalamdesk-server restore`), start it on the new host
with the same key, and point its DNS record at the new host.

## Recovery

- **A clinic container crashes:** systemd restarts it within 5 seconds.
- **The server dies:** deploy again (or replace the instance); the data volume
  is kept. If the volume is lost, create one from the latest snapshot.
- **A new host, no data volume:** `sudo /opt/nalamdesk-host/nalamdesk-host
  restore <clinic>` takes the latest backup from S3 and the key and recovery
  code from Parameter Store. Changes made after that backup are not in it.
- **A clinic needs an older copy:** restore its `.ndbackup` from S3 with
  `nalamdesk-server restore` and the clinic's recovery code.

Logs: `journalctl -u nalamdesk-clinic@<clinic>` and `docker logs nd-caddy`
through a Session Manager shell. Nothing is sent to CloudWatch.
