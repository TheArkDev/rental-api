# rental-api

Cloudflare Workers (Hono + TypeScript) API for the Rental & Tenant Management app.
Data: **D1** (`rental-db`) · Files: **R2** (`rental-files`) · Payments: **M-Pesa (Daraja STK push)** · SMS: **Africa's Talking** · E-mail: **Resend** (optional).

Full endpoint list: [`docs/API.md`](docs/API.md) (generated from the code by `python3 docs/gen_api_docs.py`).

## Setup
```bash
npm install
cp .dev.vars.example .dev.vars     # set a long random JWT_SECRET
npm run db:local                   # apply all migrations (0001-0004) to local D1
npm run dev                        # http://localhost:8787
npm test                           # offline test suite (needs Node >= 22.13)
npm run typecheck
```
Local dev needs **no** M-Pesa or SMS credentials: `MPESA_ENV=mock` confirms STK payments by itself after ~4 s, and SMS/e-mail are printed to the console. In non-production, invite/reset codes are also returned in the API response (`devInviteCode`, `devCode`).

## Production checklist
```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put MPESA_CONSUMER_KEY      # + MPESA_CONSUMER_SECRET, MPESA_SHORTCODE, MPESA_PASSKEY
npx wrangler secret put MPESA_CALLBACK_SECRET   # any long random string; it becomes part of the callback URL
npx wrangler secret put AT_API_KEY              # Africa's Talking (set AT_USERNAME / AT_SENDER_ID as vars or secrets)
# in wrangler.toml [vars]: ENVIRONMENT="production", MPESA_ENV="production", PUBLIC_URL="https://<your worker or domain>"
npm run db:remote
npm run deploy
```
* **SMS is required in production.** Tenants and managers activate their account with an 8-character code sent by SMS; with `ENVIRONMENT=production` and no Africa's Talking credentials the code is *not* shown anywhere.
* In production the mock M-Pesa gateway is disabled even if `MPESA_ENV=mock` is left set.
* The Daraja callback URL is `https://<PUBLIC_URL>/api/mpesa/callback/<MPESA_CALLBACK_SECRET>`. Safaricom does not sign callbacks, so the secret path plus matching our own pending transaction (`checkoutRequestId`) is what authenticates them.
* Rate-limit `/api/auth/*` with a Cloudflare WAF rate-limiting rule (login is not throttled in the Worker).
* The daily job needs a Workers **Paid** plan once you have more than a few dozen leases (free plans cap the number of D1 queries per invocation).

## Troubleshooting
* **Login/register fails with `HMAC key length (0)` or `server_misconfigured`**: the deployed Worker has no `JWT_SECRET`. Run `npx wrangler secret put JWT_SECRET` and paste a long random string (e.g. from `openssl rand -base64 48`). `.dev.vars` only applies to `npm run dev`. `/health` shows `secretsConfigured.jwt`.
* **App shows "Something went wrong" right after signing in** (register and login succeed, then the first screen fails): the database is missing migrations. Open `https://<your-worker>/api/health`: if `schemaUpToDate` is `false`, run `npm run db:remote` (deployed Worker) or `npm run db:local` (`npm run dev`). The API now answers `schema_outdated` with that instruction instead of a bare 500.
* Any other 500: when `ENVIRONMENT` is not `production` (or `DEBUG_ERRORS=1`) the error text is included in the response, e.g. `Something went wrong (Error: ...)`, and the app shows it with the failing request. In production it stays generic; use run `npx wrangler tail` while repeating the action; the real error is logged there.

## How billing works
* Money is stored as integer **cents**; the API speaks whole **KES** numbers.
* Rent is due **in advance** on the lease's `payment_day` (1-28). Invoices are created `INVOICE_LEAD_DAYS` (default 5) before the due date by the daily cron (08:00 Nairobi) and immediately when a lease is activated.
* If a lease starts off-cycle, the first invoice is a **prorated stub** (days / days-in-month) due on the start date; the last period is prorated at the lease end. Generation is idempotent (`UNIQUE(lease_id, period_start)`).
* A renewed lease keeps being billed until its own end date; the new lease starts the day after.
* **Late fees**: configurable per organization (flat KES or % of rent, grace days, optional cap). Applied once, after the grace period; staff can waive/adjust per invoice. No rule configured = no late fees.
* Reminders (in-app + SMS): 3 days before, on the due date, 1 / 3 / 7 days late, then weekly. Lease-expiry alerts to staff at 60 / 30 / 7 days. All de-duplicated, so re-running the cron is safe.
* Payments are applied atomically (one D1 batch with a guard), so concurrent payments can never over-pay an invoice. M-Pesa money that arrives for an already-settled invoice is parked as an **unallocated payment** (`GET /api/payments/unallocated`) that staff can apply to another invoice (`POST /api/payments/:id/allocate`).
* Invoice status is computed on read (`overdue` is correct the moment the due date passes); the stored value is refreshed by the cron.

## Files
`POST /api/files` (multipart, field `file`; JPG/PNG/WebP/HEIC/MP4/PDF up to 15 MB, content sniffed) returns a `key`. Attach the key to a maintenance request, message, document or expense. Files are only downloadable by people allowed to see the record that references them; `POST /api/files/link` mints a 10-minute signed URL so a phone can open a PDF without an auth header. Receipts work the same way (`POST /api/payments/:id/receipt-link`).

## Notes on this code base
* `src/lib/{ctx,dates,money,sql,units}.ts` were **missing from the uploaded zip** (the routes imported them). They were re-created from how the routes use them; if you still have the originals, diff them.
* Tests (`test/`) run the real route code against real `zod`, a tiny Hono stand-in and `node:sqlite` fakes for D1/R2, so they run offline. They do not exercise the real Hono router or workerd: do a quick `npm run dev` smoke test too.

## Status
- [x] Step 1: D1 schema
- [x] Step 2: Auth (+ invite/reset codes, change password, profile)
- [x] Step 3: Properties, units, tenants, leases
- [x] Step 4: Invoicing engine, payments, receipts, deposits
- [x] Step 5: M-Pesa STK push + callback
- [x] Step 6: Maintenance, files (R2), documents
- [x] Step 7: Notifications (in-app, SMS, e-mail), messages, announcements
- [x] Step 8: Dashboards, reports, expenses, organization settings, staff
- [x] Step 9: Tenant portal, daily cron

## Phase 5: meters, deposits, charges, garbage, onboarding, caretaker
Apply `migrations/0004_lease_utilities_caretaker.sql` (`npm run db:remote`). Everything is additive.

* **Rounding.** Every amount a tenant has to pay is rounded **up** to a whole shilling (200.321 becomes 201): prorated rent, late fees, water bills, charges, manual invoices.
* **Meters.** Units have `waterMeterNo` and `electricityMeterNo` (the prepaid token meter). Tenants see both (`/api/tenant/lease`, the agreement).
* **Water bill.** Set rate, fixed charge, reading day and due days with `PUT /api/utilities/settings` (organization default, or `?propertyId=`). From the reading day each month the daily job asks every tenant with a water meter to record the reading (SMS + in-app, reminders after 3/7/10 days). `POST /api/tenant/water/readings` bills `units used x rate + fixed charge` as an ordinary invoice (`kind: "water"`), payable by M-Pesa, with a receipt. The first reading of a meter only sets the baseline. Staff can enter a reading for a tenant (`POST /api/utilities/water-readings`).
* **Electricity & water deposit.** `utilityDepositPercent` (default 10) of the rent, one-off, refundable. Created with the lease (`utilityDepositAmount`), billed as an invoice (`kind: "utility_deposit"`) when the lease is activated unless `utilityDepositReceived` is true.
* **Other charges.** `POST /api/charges` per property (or unit): monthly or one-time. They are copied onto each new lease (visible to the tenant before signing; editable while the lease is a draft with `PUT /api/leases/:id/charges`) and itemised on the rent invoices (`items`).
* **Garbage collector.** `PUT /api/garbage/:propertyId`: provider, phone, collection days/time, monthly fee, payment method and details, and `billingMode`: `platform` (tenant pays the landlord's M-Pesa in the app) or `direct` (tenant pays the collector; the landlord records it with `POST /api/payments`). A monthly `garbage` invoice is created by the daily job; every payment has a receipt that says what it was for. The whole service is part of the lease agreement.
* **Lease agreement + first-login onboarding.** `GET /api/tenant/lease-agreement` (works for a draft lease: costs, deposits, meters, garbage, late fees, notice rule, move-in total). `GET /api/tenant/dashboard` carries `onboarding.required`; the app shows the lease pop-up while it is true. `POST /api/tenant/onboarding` takes the agreement acceptance, the signed paper, ID copy, a list of broken/damaged items (or `noDefects`) with photos, and move-in meter readings. Staff review with `POST /api/leases/:id/onboarding/review`.
* **Unapplied payments** (overpayments) are applied automatically, oldest bill first, splitting a payment when needed: right after the overpayment, whenever a new bill is created, and in the daily job. Anything left is still listed at `/api/payments/unallocated`.
* **Ending a lease.** `POST /api/tenant/lease/notice {vacateDate}` needs at least one calendar month's notice; rent stops at the move-out date (unpaid invoices are prorated or cancelled). The caretaker then does the move-out check (`POST /api/clearances`: final meter readings, keys, damages), and the landlord/manager refunds (`POST /api/clearances/:id/refund`): security + utility deposits (+ any unapplied credit) less damages, the final water bill and unpaid bills; the lease is closed and the unit vacated.
* **Caretaker.** A landlord invites one with `POST /api/staff {role: "caretaker"}`. A caretaker is **view-only**: every non-GET request on the staff routes is refused, financial reports, expenses, tenant messages and staff management are blocked, and tenants' ID copies are hidden. They can only create move-out clearances and **change requests** (`POST /api/change-requests`) that the landlord resolves. (Stored as role `manager` + `access = 'view_only'` because the `users.role` CHECK cannot be widened on D1 without rebuilding the table; the API reports the role as `caretaker`.)
