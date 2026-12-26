# Private clinic backup

Clinics that turn it on upload each daily `.ndbackup` file to NalamDesk's bucket
in Mumbai. The file is already encrypted on the clinic's computer and opens only
with the clinic's recovery code, which NalamDesk never receives.

It is a [Hono](https://hono.dev) app on a Lambda Web Function behind CloudFront.
File bytes go straight between the clinic and S3 over short-lived links.

An upload is a one-part S3 multipart upload. The link can only write that part,
so using it again replaces the same bytes. It becomes a stored copy only when the
clinic asks the API to complete it, which the API does once. One granted upload
is at most one copy, of the size that was signed.

## What NalamDesk holds

- The encrypted files. The bundle's manifest, in front of the encrypted database,
  is readable: app and schema version, time, a random vault ID, the size and
  checksum, and the recovery envelope (the database key, encrypted under the
  recovery code).
- For each clinic: a random folder ID, the clinic name and phone number it gave,
  public keys, the status, and the time and size of the last upload.

No private key, recovery code or password reaches the service.

## Keys

| Key | Made from | May |
| --- | --- | --- |
| Upload | Random, on the clinic's computer, wrapped by its key store | Add a new copy to its own folder, register a new recovery code |
| Restore | Derived from the recovery code (HKDF-SHA256, then Ed25519) | List and download its own folder's copies |

Neither can delete or overwrite a stored version. A computer that holds the
recovery code can take over the folder; the previous computer is then refused.
Requests are signed as in `cloud/shared/src/signing.ts`, with audience `backup`.

## Routes

| Route | Signed by | Does |
| --- | --- | --- |
| `POST /backup/enrol` | Both new keys, in the body | New folder (waits for approval), or re-attach a computer when the recovery code is already known |
| `GET /backup/status` | Either | Approval state, and whether another computer took over |
| `POST /backup/uploads` | Upload | A link for exactly these bytes (size and SHA-256 are signed into it) |
| `POST /backup/uploads/complete` | Upload | Keeps the uploaded bytes as a copy |
| `POST /backup/recovery-codes` | Upload | Adds a new recovery code's restore key |
| `GET /backup/copies`, `POST /backup/copies/download` | Restore | Lists copies, and a link for one |

Limits are in `src/limits.ts`, such as one file up to 1 GiB. Uploads a day and
stored space come from the clinic's plan ([cloud plans](../../docs/architecture/cloud-plans.md));
until plans are enforced that is at least 6 uploads a day and 40 GiB. Copies replaced by a newer one are deleted after
30 days; the newest is kept until a clinic asks for it to be removed.
Unfinished uploads are removed after a day.

A sign-up nobody approves lapses after 7 days, and the clinic can ask again. One
address (an IPv6 /64 counts as one) can start 3 new folders a week, so filling the
200 waiting places takes many networks. Revoking a fake request frees its place
at once.

## Staff

Each new clinic waits for approval. Call the number it gave, then:

```sh
npm run clinics -- list --stage production
npm run clinics -- approve <id> --stage production
npm run clinics -- revoke <id> --stage production        # stops uploads and downloads
npm run clinics -- delete <id> --yes --stage production  # removes every copy, at the clinic's request
```

Plans are set with `npm run plans` ([cloud plans](../../docs/architecture/cloud-plans.md#staff)).

## Deploy

Backup deploys with the rest of NalamDesk Cloud: the **Deploy Cloud** workflow,
or by hand from `cloud/` (see [cloud-relay.md](../../docs/architecture/cloud-relay.md)).

The repository variable `NALAMDESK_BACKUP_AUTO_APPROVE` (`-c autoApprove=true`
by hand) lets clinics upload as soon as they sign up.

Production's distribution is on CloudFront's Free flat-rate plan. The stack
makes the web ACL the plan needs; subscribe once after the first deploy, giving
the distribution, that web ACL and the hosted zone:

    aws pricing-plan-manager create-subscription --region us-east-1 \
        --plan-family CloudFront --plan-tier FREE \
        --resource-arns <distribution ARN> <web ACL ARN> <hosted zone ARN>

Apps show cloud backup only when they know where it is: set the repository
variable `NALAMDESK_BACKUP_API_URL` to the deployed address before a release.

## Tests

`npm test` runs the API over in-memory storage, the desktop's client against it
(`test/desktop.spec.ts`), and checks of the CDK stack.
