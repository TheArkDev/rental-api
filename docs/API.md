# API reference

Generated from `src/routes/*` by `docs/gen_api_docs.py`, so it matches the code. Base URL: your Worker (`http://localhost:8787` in dev).

All responses are `{ "data": ... }` (lists may add `paging`, notifications add `unread`); errors are `{ "error": { "code", "message", "details"? } }`.
Money is **whole KES** (e.g. `1500.5`). Dates are `YYYY-MM-DD`, timestamps ISO-8601 UTC.
Authenticated calls send `Authorization: Bearer <accessToken>`. **POST/PUT/PATCH must send `Content-Type: application/json` and a JSON body (use `{}` when there are no fields).**
File upload (`POST /api/files`) is `multipart/form-data` with a `file` field.


## `/api/auth`

| Method | Path | Access | Notes |
|---|---|---|---|
| POST | `/api/auth/register` | public | Tenants are NOT self-registered; they are invited by staff (Step 3). |
| POST | `/api/auth/login` | public | identifier is an email or a phone number |
| POST | `/api/auth/refresh` | public | rotates the refresh token; reuse of an old token revokes the session |
| POST | `/api/auth/logout` | public |  |
| GET | `/api/auth/me` | any signed-in user |  |
| PATCH | `/api/auth/me` | any signed-in user | name / email (a phone number change would need re-verification, so it is not offered) |
| POST | `/api/auth/change-password` | any signed-in user | returns fresh tokens because every other session is revoked |
| POST | `/api/auth/forgot-password` | public | Sends an 8-character code by SMS (phone) or e-mail. Outside production the token/code are echoed back for development. |
| POST | `/api/auth/reset-with-code` | public | Five wrong guesses burn a code. On success the user is signed in. |
| POST | `/api/auth/reset-password` | public |  |

## `/api/properties`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/properties` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/properties` | landlord/manager (caretaker: read-only) | optionally creates units in the same call (onboarding flow) |
| GET | `/api/properties/:id` | landlord/manager (caretaker: read-only) |  |
| PATCH | `/api/properties/:id` | landlord/manager (caretaker: read-only) |  |
| DELETE | `/api/properties/:id` | landlord/manager (caretaker: read-only) | soft delete; blocked while leases are active |
| GET | `/api/properties/:id/units` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/properties/:id/stats` | landlord/manager (caretaker: read-only) |  |

## `/api/units`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/units` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/units` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/units/:id` | landlord/manager (caretaker: read-only) |  |
| PATCH | `/api/units/:id` | landlord/manager (caretaker: read-only) | 'occupied' can only be set by activating a lease |
| DELETE | `/api/units/:id` | landlord/manager (caretaker: read-only) | only if it never had a lease |
| GET | `/api/units/:id/lease` | landlord/manager (caretaker: read-only) | current active lease |
| GET | `/api/units/:id/history` | landlord/manager (caretaker: read-only) | every lease this unit has had, newest first |

## `/api/tenants`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/tenants` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/tenants` | landlord/manager (caretaker: read-only) | The invite token is redeemed through POST /api/auth/reset-password (tenant sets their own password). |
| POST | `/api/tenants/:id/resend-invite` | landlord/manager (caretaker: read-only) | new code for a tenant who has not set a password yet |
| GET | `/api/tenants/:id` | landlord/manager (caretaker: read-only) |  |
| PATCH | `/api/tenants/:id` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/tenants/:id/leases` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/tenants/:id/payments` | landlord/manager (caretaker: read-only) |  |

## `/api/leases`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/leases` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/leases` | landlord/manager (caretaker: read-only) | creates a DRAFT. Rent/deposit default to the unit's values. |
| GET | `/api/leases/:id` | landlord/manager (caretaker: read-only) |  |
| PATCH | `/api/leases/:id` | landlord/manager (caretaker: read-only) | drafts only; an active lease is changed via renew/terminate |
| POST | `/api/leases/:id/activate` | landlord/manager (caretaker: read-only) | The unique index "one active lease per unit" is the final guard against races. |
| POST | `/api/leases/:id/terminate` | landlord/manager (caretaker: read-only) | lease -> terminated, unit -> vacant, unpaid future invoices cancelled |
| POST | `/api/leases/:id/renew` | landlord/manager (caretaker: read-only) | old lease -> renewed, new active lease starts the day after; unit stays occupied |
| POST | `/api/leases/:id/deposit` | landlord/manager (caretaker: read-only) | record (part of) the security deposit |
| GET | `/api/leases/:id/charges` | landlord/manager (caretaker: read-only) | ·  PUT /api/leases/:id/charges — the other charges shown to the tenant before signing (draft only) |
| PUT | `/api/leases/:id/charges` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/leases/:id/agreement` | landlord/manager (caretaker: read-only) | exactly what the tenant sees and signs |
| GET | `/api/leases/:id/onboarding` | landlord/manager (caretaker: read-only) | the tenant's signed paper, ID copy, condition list and move-in readings |
| POST | `/api/leases/:id/onboarding/review` | landlord/manager (caretaker: read-only) | { decision, note } — approve the move-in paperwork or ask for changes |
| POST | `/api/leases/:id/notice` | landlord/manager | record a tenant's notice on their behalf (landlord/manager can agree a shorter notice) |

## `/api/invoices`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/invoices` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/invoices/summary` | landlord/manager (caretaker: read-only) | numbers for the rent-collection header cards |
| POST | `/api/invoices/generate` | landlord/manager (caretaker: read-only) | run the invoice generator now (all leases, or one) |
| POST | `/api/invoices` | landlord/manager (caretaker: read-only) | a one-off charge (water bill, repair recharge...). Rent invoices come from the generator. |
| GET | `/api/invoices/:id` | landlord/manager (caretaker: read-only) | includes the payments applied to it |
| PATCH | `/api/invoices/:id` | landlord/manager (caretaker: read-only) | adjust notes, due date or waive/change the late fee |
| POST | `/api/invoices/:id/cancel` | landlord/manager (caretaker: read-only) | only invoices with no payments on them |
| POST | `/api/invoices/:id/send-reminder` | landlord/manager (caretaker: read-only) |  |

## `/api/payments`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/payments` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/payments` | landlord/manager (caretaker: read-only) | staff records a payment received (cash, bank, M-Pesa paybill, card) |
| POST | `/api/payments/mpesa/stk-push` | landlord/manager (caretaker: read-only) | staff triggers the M-Pesa prompt on a tenant's phone |
| GET | `/api/payments/mpesa/status/:id` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/payments/unallocated` | landlord/manager (caretaker: read-only) | money received after an invoice was already settled (e.g. double M-Pesa) |
| POST | `/api/payments/:id/allocate` | landlord/manager (caretaker: read-only) | { invoiceId } — apply an unallocated payment to another invoice of the same lease |
| GET | `/api/payments/:id` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/payments/:id/receipt` | landlord/manager (caretaker: read-only) | receipt data for in-app display |
| POST | `/api/payments/:id/receipt-link` | landlord/manager (caretaker: read-only) | short-lived public URL of the printable receipt |

## `/api/maintenance`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/maintenance` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/maintenance` | landlord/manager (caretaker: read-only) | staff logs a request (on behalf of a tenant, or for the building) |
| GET | `/api/maintenance/:id` | landlord/manager (caretaker: read-only) | with its status timeline |
| PATCH | `/api/maintenance/:id` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/maintenance/:id/assign` | landlord/manager (caretaker: read-only) | assignedTo is a staff user id (or null to unassign) |
| POST | `/api/maintenance/:id/status` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/maintenance/:id/complete` | landlord/manager (caretaker: read-only) |  |

## `/api/files`

| Method | Path | Access | Notes |
|---|---|---|---|
| POST | `/api/files` | any member incl. caretaker | (maintenance photos, documents, messages) which makes the file visible to the right people. |
| POST | `/api/files/link` | any member incl. caretaker | { key } -> short-lived public URL, so a phone browser / PDF viewer can open a file without an auth header |
| GET | `/api/files/:a/:b/:name` | any member incl. caretaker |  |

## `/api/documents`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/documents` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/documents` | landlord/manager (caretaker: read-only) | attach an uploaded file (POST /api/files first) to a tenant, lease, etc. |
| GET | `/api/documents/:id` | landlord/manager (caretaker: read-only) |  |
| DELETE | `/api/documents/:id` | landlord/manager (caretaker: read-only) | also removes the stored object when nothing else points at it |

## `/api/messages`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/messages/conversations` | any member | staff inbox: one row per tenant who has a thread |
| GET | `/api/messages/unread-count` | any member |  |
| GET | `/api/messages` | any member | (tenants: their own thread, no `with`) |
| POST | `/api/messages` | any member | staff must pass recipientId (tenant user id); tenants always write to management |
| GET | `/api/messages/:id` | any member |  |

## `/api/announcements`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/announcements` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/announcements` | landlord/manager (caretaker: read-only) | whole organization, or one property. Tenants get an in-app notification (and optionally an SMS). |
| DELETE | `/api/announcements/:id` | landlord/manager (caretaker: read-only) |  |

## `/api/notifications`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/notifications` | any signed-in user |  |
| PATCH | `/api/notifications/read-all` | any signed-in user | (registered before /read so the static paths never shadow each other) |
| PATCH | `/api/notifications/read` | any signed-in user | { ids: [...] } |

## `/api/dashboard`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/dashboard/summary` | landlord/manager (caretaker: read-only) |  |
| GET | `/api/dashboard/occupancy` | landlord/manager (caretaker: read-only) | per property |
| GET | `/api/dashboard/collections` | landlord/manager (caretaker: read-only) | expected vs collected, oldest first |

## `/api/reports`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/reports/income-expense` | landlord/manager |  |
| GET | `/api/reports/tenant-statement/:tenantId` | landlord/manager | invoices, payments and a running balance |
| GET | `/api/reports/property-performance` | landlord/manager |  |

## `/api/expenses`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/expenses` | landlord/manager |  |
| POST | `/api/expenses` | landlord/manager |  |
| DELETE | `/api/expenses/:id` | landlord/manager |  |

## `/api/organizations`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/organizations` | landlord/manager (caretaker: read-only) | the caller's own organization (a landlord/manager only ever sees one) |
| GET | `/api/organizations/:id` | landlord/manager (caretaker: read-only) |  |
| PATCH | `/api/organizations/:id` | landlord |  |
| GET | `/api/organizations/:id/late-fee-rule` | landlord/manager (caretaker: read-only) | the organization-wide default rule (or null) |
| PUT | `/api/organizations/:id/late-fee-rule` | landlord |  |

## `/api/staff`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/staff` | landlord |  |
| POST | `/api/staff` | landlord | invite a property manager; they set their password with the SMS code |
| PATCH | `/api/staff/:id` | landlord | activate / deactivate a manager (landlords cannot deactivate themselves) |

## `/api/tenant`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/tenant/dashboard` | tenant |  |
| GET | `/api/tenant/lease` | tenant |  |
| GET | `/api/tenant/invoices` | tenant |  |
| GET | `/api/tenant/invoices/:id` | tenant |  |
| GET | `/api/tenant/payments` | tenant | receipts history |
| POST | `/api/tenant/payments` | tenant | start an M-Pesa STK push for one of my invoices |
| GET | `/api/tenant/payments/status/:id` | tenant | the app polls this after the STK prompt |
| GET | `/api/tenant/payments/:id/receipt` | tenant | and POST .../receipt-link |
| POST | `/api/tenant/payments/:id/receipt-link` | tenant |  |
| GET | `/api/tenant/maintenance` | tenant | ---- maintenance ---- |
| POST | `/api/tenant/maintenance` | tenant |  |
| GET | `/api/tenant/maintenance/:id` | tenant |  |
| POST | `/api/tenant/maintenance/:id/rate` | tenant | once the job is completed |
| GET | `/api/tenant/documents` | tenant | ---- documents ---- |
| POST | `/api/tenant/documents` | tenant |  |
| GET | `/api/tenant/announcements` | tenant |  |
| GET | `/api/tenant/lease-agreement` | tenant | everything the tenant is agreeing to, before and after signing |
| GET | `/api/tenant/onboarding` | tenant | { required } is true on the first login (and again if the landlord asks for changes) |
| POST | `/api/tenant/onboarding` | tenant | upload keys come from POST /api/files |
| GET | `/api/tenant/water` | tenant |  |
| POST | `/api/tenant/water/readings` | tenant | { reading, photoKey? } |
| POST | `/api/tenant/lease/notice` | tenant | { vacateDate, reason? } — at least one month from today |
| GET | `/api/tenant/clearance` | tenant | status of the move-out check and deposit refund |

## `/api/utilities`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/utilities/settings` | landlord/manager (caretaker: read-only) | the property's own settings, or the organization default |
| PUT | `/api/utilities/settings` | landlord | landlord only. Without propertyId this is the organization default. |
| GET | `/api/utilities/water-bills` | landlord/manager (caretaker: read-only) | who has been asked, who has submitted, who is billed |
| POST | `/api/utilities/water-readings` | landlord/manager | { leaseId, reading } — staff enters the reading when the tenant cannot |
| GET | `/api/utilities/readings` | landlord/manager (caretaker: read-only) | meter history of a unit |

## `/api/charges`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/charges` | landlord/manager (caretaker: read-only) |  |
| POST | `/api/charges` | landlord/manager (caretaker: read-only) | applies to leases drafted from now on (existing leases keep what the tenant agreed to) |
| PATCH | `/api/charges/:id` | landlord/manager (caretaker: read-only) |  |
| DELETE | `/api/charges/:id` | landlord/manager (caretaker: read-only) |  |

## `/api/garbage`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/garbage/:propertyId` | landlord/manager (caretaker: read-only) |  |
| PUT | `/api/garbage/:propertyId` | landlord/manager (caretaker: read-only) | create or replace |
| DELETE | `/api/garbage/:propertyId` | landlord/manager (caretaker: read-only) | stops future garbage bills (past bills and receipts stay) |

## `/api/clearances`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/clearances` | landlord/manager/caretaker |  |
| GET | `/api/clearances/preview` | landlord/manager/caretaker | what the refund would be right now (for the caretaker's checklist and the landlord) |
| POST | `/api/clearances` | landlord/manager/caretaker | the caretaker (or staff) signs the unit off after inspecting it and reading the meters |
| PATCH | `/api/clearances/:id` | landlord/manager | the landlord adjusts the damages after the caretaker's assessment (before refunding) |
| POST | `/api/clearances/:id/refund` | landlord/manager | pays unpaid bills out of the deposits, records the refund and closes the lease |

## `/api/change-requests`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/change-requests` | landlord/manager/caretaker | a caretaker sees their own requests; landlords and managers see all |
| POST | `/api/change-requests` | landlord/manager/caretaker |  |
| PATCH | `/api/change-requests/:id` | landlord/manager | { status: done/declined, note } — landlord/manager, after making the change themselves |

## `/api`

| Method | Path | Access | Notes |
|---|---|---|---|
| POST | `/api/mpesa/callback/:secret` | public | Daraja posts the STK result here. Always answer 200 so Safaricom does not retry forever. |
| GET | `/api/receipts/:token` | public | printable HTML receipt behind a 15 minute signed link |
| GET | `/api/shared/file/:token` | public | streams a file behind a 10 minute signed link (see POST /api/files/link) |
