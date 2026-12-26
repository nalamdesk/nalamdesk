# NalamDesk landing (`landing/`)

Public marketing homepage for **nalamdesk.com**. Astro 7 served as
Cloudflare Workers Static Assets (worker `nalamdesk-landing`, assets
from `./dist`, see `wrangler.jsonc`). Persuade surface in the lightbox
world; the surface brief with the direction contract lives at
`.impeccable/surfaces/landing-index.md`.

## Commands

- `npm run dev` (local preview)
- `npm run build` (Astro build to `dist/`)
- `npm test` (the desktop update feed's addresses)
- `npm run preview` (serve `dist/`)
- `npm run deploy:dry-run` (validate worker config, no credentials)
- `npm run deploy` (build output live via Wrangler, needs Cloudflare auth)

Node 22. The `@astrojs/cloudflare` adapter emits the worker entry plus
static assets; `wrangler.jsonc` is its generated config, committed.
Fonts are self-hosted variable woff2 in `public/fonts/` (OFL, via
fontsource); no third-party requests on the page.

## Pages

The home page is short on purpose: a visitor should get the point from the
headline, three real screens and one button. Longer detail goes on its own
page: `/features/`, `/server/`, `/pricing/`, `/hosting/`, `/security/`,
`/abdm/`, `/questions/`, `/refunds/` and `/contact/`. New detail belongs there, not on the home page.

- `src/layouts/Site.astro` is the header and footer, `Detail.astro` the layout
  of the detail pages, and `src/lib/links.ts` the shared addresses.
- `public/screens/` holds the app screenshots, one for desktop and one
  (`-phone`) for phones. Retake them when those screens change.
- The desktop app opens `https://nalamdesk.com/#get`, so keep that id.
- Adding a page also means adding it to `public/sitemap.xml`.

## Scope

The desktop app and the self-hosted NalamDesk Server (app and browser
clients, facilities and departments, per-facility roles, vault key
providers, off-site backups), the Cloud plans and their limits (no amounts
until the production launch), plus two labelled exceptions: the hosted
service as early access to the beta (no price; visitors ask for a clinic on
the test environment and we approve each one) and NHA's Digital Health
Incentive Scheme (recheck https://abdm.gov.in/DHIS when its terms end in
March 2027; NalamDesk is not live on production ABDM). No placeholders:
everything else renders finished copy drawn from shipped workflows (queue and
triage, consult guardrails, vitals, print, receipts and day close, vault,
backups, roles, server). Server setup links to the docs, not to a download.

## Landing vs docs split

Landing carries outcomes and checkable proof. Step-by-step how-tos live in the
Docusaurus site (`cloud/documentation`, deployed at
https://docs.nalamdesk.com/), which the header Docs link
points at. The docs navbar links back to https://nalamdesk.com.

## Security releases

`public/updates/security-releases.json` lists the releases that fix a security
problem (`{"versions": ["0.0.17"]}`). Self-hosted servers read it to mark an
available update. Add a version there when you publish such a fix.

## Deploy pipeline

`.github/workflows/deploy-landing.yml` builds on every PR with a
credential-free `wrangler deploy --dry-run`, and deploys on pushes to
`master`. Required repo secrets: `CLOUDFLARE_API_TOKEN` (recommend the
“Edit Cloudflare Workers” template, covering Workers Scripts plus the
KV/Images rights behind the adapter's SESSION/IMAGES bindings) and
`CLOUDFLARE_ACCOUNT_ID`.

Why Wrangler and not `cf deploy`: `cf` (beta) cannot consume the Astro
adapter's build output yet (it demands `.cloudflare/output/v0/`),
while `wrangler deploy` validates cleanly. `cf` stays available for
account, DNS, and domain commands. Re-evaluate `cf deploy` when `cf`
leaves beta.

Custom domain (declared in `wrangler.jsonc` as a `custom_domain` route
and applied by every deploy): `nalamdesk.com` must live in the same
Cloudflare account (it does). First deploy attaches it and provisions
the certificate; the worker serves `<name>.workers.dev` until then.

`www.nalamdesk.com` is served by a separate tiny worker,
`nalamdesk-www-redirect` (`www-redirect/`), which 301s every request to
the same path on `nalamdesk.com`. The same pipeline deploys it with
`npm run deploy:www`. If the zone already has
a manual `www` DNS record, the first deploy fails on the custom-domain
conflict: delete that record in Cloudflare DNS and rerun the deploy.

## Rules carried from the brief

Light theme locked, one accent (Trust Blue `#1868db`),
real product truth only, no testimonials, customers, benchmarks, pricing, or
deployment claims. Mobile first: single column below `md`, fluid
`clamp()` hero type, `min-w-0` on every grid child.
