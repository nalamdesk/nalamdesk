# Cloud plans

What NalamDesk Cloud does for a clinic costs money, so each service has a quota
that comes from the clinic's plan (#403). The desktop app and self-hosted
servers need no plan and are not limited by one.

## Plans

| Quota | Free | Starter | Pro |
| --- | --- | --- | --- |
| ABDM relay calls a day | 0 | 2,000 | 10,000 |
| Backup stored | 0 | 10 GiB | 40 GiB |
| Backup uploads a day | 0 | 2 | 6 |
| SMS a month (#405) | 0 | 100 | 500 |
| Email a month (#405) | 0 | 500 | 2,000 |

ABDM is part of the paid plans, not sold on its own: the government wants
citizens on ABDM, but for a clinic capturing and sharing the details is extra
work, so few would buy it separately. Starter is ₹299 a month or ₹2,999 a year, and Pro ₹799 or ₹7,999; the
website shows each plan's ABDM and backup limits, and keeps the prices off
until the production launch. They are written once, in
`cloud/shared/src/plans.ts`.

A fourth plan, `legacy`, is what every clinic had before plans: 2,000 ABDM calls
a day, 40 GiB of backup and 6 uploads a day.

## Enforcement

A stage does not enforce plans until the repository variable
`NALAMDESK_PLAN_DEFAULT` is `free` (`-c planDefault=free` by hand). Until then
every clinic keeps at least the `legacy` quotas, so nobody is cut off. A plan
can only add to them.

Before turning it on, give each clinic that already uses a service its plan
(see Staff below). Anyone without one then drops to Free: ABDM calls answer
`402 plan_required`, and so do new backup uploads. Stored backup copies stay
listed and can be downloaded; nothing is deleted.

## Accounts

The Core `accounts` table (ap-south-1, point-in-time recovery, retained) holds
each account's plan, status and dates, and the members it covers: a
paired clinic (`cln_...`) or a backup folder. One account can cover several, and
their usage counts together. Every change writes an audit row saying who made
it. The table holds no clinical data, names, phone numbers or recovery codes.

A subscription ends like this:

| State | Keeps the plan until |
| --- | --- |
| Cancelled | The end of the period |
| Payment failed | The end of the grace period |
| Trial, or set by staff with an end date | That date |
| Paid and active | It is changed; a late renewal notice never cuts a clinic off |
| Paid ahead (prepaid) | 7 days after a paid month ends, 15 after a year |

A downgrade waits for its date. Services read an account at most 30 seconds
after it changes. If the table cannot be read, a clinic gets the `legacy` quotas
rather than an error.

## Paying

One Razorpay payment for a month or a year, in [`cloud/billing`](../../cloud/billing/README.md)
(sandbox, test keys). It writes the same accounts as the staff commands below.

## Staff

With AWS credentials, from `cloud/backup`:

```sh
npm run plans -- show backup <backup-id> --stage production
npm run plans -- set backup <backup-id> pro --by Asha --stage production
npm run plans -- set relay <clinic-id> starter --by Asha --stage sandbox
npm run plans -- set backup <backup-id> starter --from 2027-01-01 --by Asha
npm run plans -- link <account-id> relay <clinic-id> --by Asha
```

Backup IDs come from `npm run clinics -- list`; clinic IDs from the ops console.

## Not built yet

Usage on the Plan screen (Settings shows the plan, its limits and payment) and
the plan choice after setup (#403), plan controls in
the ops console, SMS and email (#405), and live payments (#404).
