# NalamDesk billing

Paying for a [cloud plan](../../docs/architecture/cloud-plans.md) (#404). One
payment for a month or a year on a Razorpay payment link; no autopay. Runs on the sandbox
only (`cloud/services.json`), and takes only test keys there.

## How it works

1. A clinic's computer sends a signed `POST /billing/checkout {plan, period}`. It signs
   with the key it already has: the backup folder's upload key, or the paired
   device's. An `also` proof signed by the second key puts both on one plan.
2. The API makes a payment link and records an order in Core's accounts table.
   Card, UPI and bank details are only ever typed on Razorpay's page.
3. Razorpay calls `POST /billing/webhook`. A signed `payment_link.paid` turns
   the plan on. `GET /billing/plan` also asks Razorpay about unpaid links, so a
   lost webhook only delays it until the clinic looks.

The plan and the order's `paid` mark are written together, so a payment counts
once. Prices are in [`plans.ts`](../shared/src/plans.ts); the rest of the terms
are in [`purchase.ts`](src/purchase.ts):

| | Month | Year |
| --- | --- | --- |
| Starter | ₹299 | ₹2,999 |
| Pro | ₹799 | ₹7,999 |
| Grace after the end | 7 days | 15 days |
| Next one can be paid | last 7 days | last 60 days |

Moving from monthly to yearly on the same plan can be done at any time, and the
new year starts when the paid month ends. An upgrade starts at once and takes
the unused part of what was paid off the price, rounded down to whole rupees. A
downgrade waits for the paid time to end. If the latest try to pay an open link
failed, `GET /billing/plan` says so and the Plan screen shows it.

| Route | Signed by | Answers |
| --- | --- | --- |
| `GET /health` | | `{ok}` |
| `GET /billing/plan` | clinic | Plan, paid-until, limits, prices, payments |
| `POST /billing/checkout` | clinic | `{url, amount, currency, orderId, testMode}` |
| `POST /billing/webhook` | Razorpay (HMAC) | `{ok}` |

## Razorpay keys

The account is named only here, so moving to another one (say a company's) is
three new values. They are read again within five minutes; no redeploy.

In the Razorpay dashboard, switch to **Test Mode** and create an API key. Then,
with AWS credentials:

```sh
STAGE=sandbox
read -r  KEY_ID      # rzp_test_...
read -rs KEY_SECRET  # typed or pasted, not shown
aws ssm put-parameter --region ap-south-1 --type SecureString --overwrite \
  --name /nalamdesk/$STAGE/billing/razorpay-key-id --value "$KEY_ID"
aws ssm put-parameter --region ap-south-1 --type SecureString --overwrite \
  --name /nalamdesk/$STAGE/billing/razorpay-key-secret --value "$KEY_SECRET"
```

For the webhook, still in Test Mode, add `<billing URL>/billing/webhook` with
the events `payment_link.paid` and `refund.processed`, and a secret you make up
(`openssl rand -hex 32`). Store the same secret as
`/nalamdesk/$STAGE/billing/razorpay-webhook-secret`. The billing URL is the
deploy's `BillingUrl` output.

Without the first two values the API answers `503 billing_not_configured`.
Production takes only `rzp_live_` keys and every other stage only `rzp_test_`
keys. The other kind counts as not set, so a test payment cannot turn on a real
plan and the sandbox cannot take real money.

Each payment link sets `options.checkout.name` to `NalamDesk`
([Razorpay: change business name](https://razorpay.com/docs/api/payments/payment-links/change-business-name)),
so the payment page does not show the account's name. Receipts and bank
statements may still carry the account's name.

## When a payment needs a person

The `nalamdesk-<stage>-billing-review` alarm emails the budget contact when the
log has `"code":"needs_review"`:

- **A payment that does not fit**, such as too little, or a second full payment
  for a plan that cannot take another year. The order is marked `review`.
  Refund it in Razorpay, or give the plan with `npm run plans` in
  `cloud/backup`.
- **A refund.** The plan is not changed automatically; change it with
  `npm run plans`.

## Develop

```sh
npm ci
npm run typecheck && npm test
npm run synth
```
