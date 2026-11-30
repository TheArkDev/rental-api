import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { secureHeaders } from 'hono/secure-headers';
import type { AppEnv } from './types';
import { HttpError } from './lib/errors';
import authRoutes from './routes/auth';

const app = new Hono<AppEnv>();

app.use('*', secureHeaders());
app.use('/api/*', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type'] })); // tighten for Flutter web

app.get('/health', (c) => c.json({ ok: true, ts: new Date().toISOString() }));

app.route('/api/auth', authRoutes);
// Step 3: properties, units, tenants, leases mount here

app.notFound((c) => c.json({ error: { code: 'not_found', message: 'Route not found' } }, 404));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ error: { code: err.code, message: err.message } }, err.status);
  }
  console.error(err);
  return c.json({ error: { code: 'internal_error', message: 'Something went wrong' } }, 500);
});

export default {
  fetch: app.fetch,
  // Step 4: scheduled() handler for invoice generation, late fees, reminders
} satisfies ExportedHandler<AppEnv['Bindings']>;
