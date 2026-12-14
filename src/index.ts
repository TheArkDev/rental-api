import { Hono } from 'hono';
import type { Context } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv } from './types';
import { HttpError } from './lib/errors';
import authRoutes from './routes/auth';
import propertyRoutes from './routes/properties';
import unitRoutes from './routes/units';
import tenantRoutes from './routes/tenants';
import leaseRoutes from './routes/leases';
import invoiceRoutes from './routes/invoices';
import paymentRoutes from './routes/payments';
import publicRoutes from './routes/public';
import maintenanceRoutes from './routes/maintenance';
import fileRoutes from './routes/files';
import documentRoutes from './routes/documents';
import messageRoutes from './routes/messages';
import announcementRoutes from './routes/announcements';
import notificationRoutes from './routes/notifications';
import dashboardRoutes from './routes/dashboard';
import reportRoutes from './routes/reports';
import expenseRoutes from './routes/expenses';
import organizationRoutes from './routes/organizations';
import staffRoutes from './routes/staff';
import tenantPortalRoutes from './routes/tenantPortal';
import utilityRoutes from './routes/utilities';
import chargeRoutes from './routes/charges';
import garbageRoutes from './routes/garbage';
import clearanceRoutes from './routes/clearances';
import changeRequestRoutes from './routes/changeRequests';
import { runDaily } from './lib/invoicing';

const app = new Hono<AppEnv>();

app.use('*', secureHeaders());
app.use('/api/*', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] })); // tighten for Flutter web

// (kept for compatibility; same answer as /api/health)

// Public liveness + schema check. `build` changes whenever the API code changes, so you can tell what is deployed.
const BUILD = '2026-12-14.1';
const health = async (c: Context<AppEnv>) => {
  let schemaUpToDate = false;
  let detail: string | undefined;
  try {
    const row = await c.env.DB.prepare(
      `SELECT (SELECT COUNT(*) FROM pragma_table_info('payments') WHERE name = 'kind') AS kind,
              (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'announcements') AS ann,
              (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'lease_clearances') AS clr`,
    ).first<{ kind: number; ann: number; clr: number }>();
    schemaUpToDate = !!row && row.kind > 0 && row.ann > 0 && row.clr > 0;
  } catch (e) {
    detail = String((e as Error)?.message ?? e).slice(0, 200);
  }
  return c.json({
    ok: true, build: BUILD, ts: new Date().toISOString(), schemaUpToDate,
    secretsConfigured: { jwt: !!c.env.JWT_SECRET && c.env.JWT_SECRET.length >= 16 },
    hint: schemaUpToDate ? undefined : 'Run "npm run db:remote" to apply the latest migrations.',
    detail,
  });
};
app.get('/health', health);
app.get('/api/health', health);

app.route('/api/auth', authRoutes);
app.route('/api/properties', propertyRoutes);
app.route('/api/units', unitRoutes);
app.route('/api/tenants', tenantRoutes);
app.route('/api/leases', leaseRoutes);
app.route('/api/invoices', invoiceRoutes);
app.route('/api/payments', paymentRoutes);
app.route('/api/maintenance', maintenanceRoutes);
app.route('/api/files', fileRoutes);
app.route('/api/documents', documentRoutes);
app.route('/api/messages', messageRoutes);
app.route('/api/announcements', announcementRoutes);
app.route('/api/notifications', notificationRoutes);
app.route('/api/dashboard', dashboardRoutes);
app.route('/api/reports', reportRoutes);
app.route('/api/expenses', expenseRoutes);
app.route('/api/organizations', organizationRoutes);
app.route('/api/staff', staffRoutes);
app.route('/api/tenant', tenantPortalRoutes);
app.route('/api/utilities', utilityRoutes);
app.route('/api/charges', chargeRoutes);
app.route('/api/garbage', garbageRoutes);
app.route('/api/clearances', clearanceRoutes);
app.route('/api/change-requests', changeRequestRoutes);
app.route('/api', publicRoutes); // unauthenticated: M-Pesa callback, receipt links

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status);
  }
  console.error(err);
  // The most common deployment mistake: new code on an old database. Say so instead of a blank "Something went wrong".
  if (/no such (table|column)/i.test(String((err as Error)?.message ?? err))) {
    return c.json({ error: { code: 'schema_outdated', message: 'The server database is out of date. Run "npm run db:remote" (apply all migrations), then try again.' } }, 500);
  }
  if (/HMAC key length|JWT_SECRET/i.test(String((err as Error)?.message ?? err)) || !c.env.JWT_SECRET) {
    return c.json({ error: { code: 'server_misconfigured', message: 'The server has no JWT_SECRET. Run: npx wrangler secret put JWT_SECRET (any long random string), then try again.' } }, 500);
  }
  // Outside production (or with DEBUG_ERRORS=1) include the real reason so the app can show it.
  const debug = c.env.ENVIRONMENT !== 'production' || c.env.DEBUG_ERRORS === '1';
  const reason = `${(err as Error)?.name ?? 'Error'}: ${String((err as Error)?.message ?? err).slice(0, 300)}`;
  return c.json({ error: { code: 'internal_error', message: debug ? `Something went wrong (${reason})` : 'Something went wrong' } }, 500);
});

export default {
  fetch: app.fetch,
  // Daily at 05:00 UTC (08:00 Nairobi): invoices, overdue flags, late fees, reminders, lease-expiry alerts
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(runDaily(env).then((r) => console.log('daily job', JSON.stringify(r))));
  },
} satisfies ExportedHandler<AppEnv['Bindings']>;
