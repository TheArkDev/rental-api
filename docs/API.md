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
| GET | `/api/properties` | staff |  |
| POST | `/api/properties` | staff | optionally creates units in the same call (onboarding flow) |
| GET | `/api/properties/:id` | staff |  |
| PATCH | `/api/properties/:id` | staff |  |
| DELETE | `/api/properties/:id` | staff | soft delete; blocked while leases are active |
| GET | `/api/properties/:id/units` | staff |  |
| GET | `/api/properties/:id/stats` | staff |  |

## `/api/units`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/units` | staff |  |
| POST | `/api/units` | staff |  |
| GET | `/api/units/:id` | staff |  |
| PATCH | `/api/units/:id` | staff | 'occupied' can only be set by activating a lease |
| DELETE | `/api/units/:id` | staff | only if it never had a lease |
| GET | `/api/units/:id/lease` | staff | current active lease |
| GET | `/api/units/:id/history` | staff | every lease this unit has had, newest first |

## `/api/tenants`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/tenants` | staff |  |
| POST | `/api/tenants` | staff | The invite token is redeemed through POST /api/auth/reset-password (tenant sets their own password). |
| POST | `/api/tenants/:id/resend-invite` | staff | new code for a tenant who has not set a password yet |
| GET | `/api/tenants/:id` | staff |  |
| PATCH | `/api/tenants/:id` | staff |  |
| GET | `/api/tenants/:id/leases` | staff |  |
| GET | `/api/tenants/:id/payments` | staff |  |

## `/api/leases`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/leases` | staff |  |
| POST | `/api/leases` | staff | creates a DRAFT. Rent/deposit default to the unit's values. |
| GET | `/api/leases/:id` | staff |  |
| PATCH | `/api/leases/:id` | staff | drafts only; an active lease is changed via renew/terminate |
| POST | `/api/leases/:id/activate` | staff | The unique index "one active lease per unit" is the final guard against races. |
| POST | `/api/leases/:id/terminate` | staff | lease -> terminated, unit -> vacant, unpaid future invoices cancelled |
| POST | `/api/leases/:id/renew` | staff | old lease -> renewed, new active lease starts the day after; unit stays occupied |
| POST | `/api/leases/:id/deposit` | staff | record (part of) the security deposit |

## `/api/invoices`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/invoices` | staff |  |
| GET | `/api/invoices/summary` | staff | numbers for the rent-collection header cards |
| POST | `/api/invoices/generate` | staff | run the invoice generator now (all leases, or one) |
| POST | `/api/invoices` | staff | a one-off charge (water bill, repair recharge...). Rent invoices come from the generator. |
| GET | `/api/invoices/:id` | staff | includes the payments applied to it |
| PATCH | `/api/invoices/:id` | staff | adjust notes, due date or waive/change the late fee |
| POST | `/api/invoices/:id/cancel` | staff | only invoices with no payments on them |
| POST | `/api/invoices/:id/send-reminder` | staff |  |

## `/api/payments`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/payments` | staff |  |
| POST | `/api/payments` | staff | staff records a payment received (cash, bank, M-Pesa paybill, card) |
| POST | `/api/payments/mpesa/stk-push` | staff | staff triggers the M-Pesa prompt on a tenant's phone |
| GET | `/api/payments/mpesa/status/:id` | staff |  |
| GET | `/api/payments/unallocated` | staff | money received after an invoice was already settled (e.g. double M-Pesa) |
| POST | `/api/payments/:id/allocate` | staff | { invoiceId } — apply an unallocated payment to another invoice of the same lease |
| GET | `/api/payments/:id` | staff |  |
| GET | `/api/payments/:id/receipt` | staff | receipt data for in-app display |
| POST | `/api/payments/:id/receipt-link` | staff | short-lived public URL of the printable receipt |

## `/api/maintenance`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/maintenance` | staff |  |
| POST | `/api/maintenance` | staff | staff logs a request (on behalf of a tenant, or for the building) |
| GET | `/api/maintenance/:id` | staff | with its status timeline |
| PATCH | `/api/maintenance/:id` | staff |  |
| POST | `/api/maintenance/:id/assign` | staff | assignedTo is a staff user id (or null to unassign) |
| POST | `/api/maintenance/:id/status` | staff |  |
| POST | `/api/maintenance/:id/complete` | staff |  |

## `/api/files`

| Method | Path | Access | Notes |
|---|---|---|---|
| POST | `/api/files` | any member | (maintenance photos, documents, messages) which makes the file visible to the right people. |
| POST | `/api/files/link` | any member | { key } -> short-lived public URL, so a phone browser / PDF viewer can open a file without an auth header |
| GET | `/api/files/:a/:b/:name` | any member |  |

## `/api/documents`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/documents` | staff |  |
| POST | `/api/documents` | staff | attach an uploaded file (POST /api/files first) to a tenant, lease, etc. |
| GET | `/api/documents/:id` | staff |  |
| DELETE | `/api/documents/:id` | staff | also removes the stored object when nothing else points at it |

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
| GET | `/api/announcements` | staff |  |
| POST | `/api/announcements` | staff | whole organization, or one property. Tenants get an in-app notification (and optionally an SMS). |
| DELETE | `/api/announcements/:id` | staff |  |

## `/api/notifications`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/notifications` | any signed-in user |  |
| PATCH | `/api/notifications/read-all` | any signed-in user | (registered before /read so the static paths never shadow each other) |
| PATCH | `/api/notifications/read` | any signed-in user | { ids: [...] } |

## `/api/dashboard`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/dashboard/summary` | staff |  |
| GET | `/api/dashboard/occupancy` | staff | per property |
| GET | `/api/dashboard/collections` | staff | expected vs collected, oldest first |

## `/api/reports`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/reports/income-expense` | staff |  |
| GET | `/api/reports/tenant-statement/:tenantId` | staff | invoices, payments and a running balance |
| GET | `/api/reports/property-performance` | staff |  |

## `/api/expenses`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/expenses` | staff |  |
| POST | `/api/expenses` | staff |  |
| DELETE | `/api/expenses/:id` | staff |  |

## `/api/organizations`

| Method | Path | Access | Notes |
|---|---|---|---|
| GET | `/api/organizations` | staff | the caller's own organization (a landlord/manager only ever sees one) |
| GET | `/api/organizations/:id` | staff |  |
| PATCH | `/api/organizations/:id` | landlord |  |
| GET | `/api/organizations/:id/late-fee-rule` | staff | the organization-wide default rule (or null) |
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

## `/api`

| Method | Path | Access | Notes |
|---|---|---|---|
| POST | `/api/mpesa/callback/:secret` | public | Daraja posts the STK result here. Always answer 200 so Safaricom does not retry forever. |
| GET | `/api/receipts/:token` | public | printable HTML receipt behind a 15 minute signed link |
| GET | `/api/shared/file/:token` | public | streams a file behind a 10 minute signed link (see POST /api/files/link) |
