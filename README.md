# rental-api

Cloudflare Workers (Hono + TypeScript) API for the Rental & Tenant Management app.
Data: D1 (`rental-db`), files: R2 (`rental-files`).

## Setup
```bash
npm install
cp .dev.vars.example .dev.vars     # set a long random JWT_SECRET
npm run db:local                   # apply migrations to local D1
npm run dev                        # http://localhost:8787
```

## Production
```bash
npx wrangler secret put JWT_SECRET
# set ENVIRONMENT = "production" in wrangler.toml
npm run db:remote
npm run deploy
```

## Status
- [x] Step 1: D1 schema (migrations/)
- [x] Step 2: Auth (register, login, refresh, logout, me, forgot/reset password)
- [x] Step 3: Properties, units, tenants (invite flow), leases (activate/terminate/renew)
- [ ] Step 4: Invoicing engine, payments, receipts
