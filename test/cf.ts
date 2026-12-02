// Cloudflare binding shims for tests: D1 on node:sqlite, R2 on a Map.
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync } from 'node:fs';

export function makeD1(migrationsDir: string) {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  for (const f of readdirSync(migrationsDir).filter((x) => x.endsWith('.sql')).sort()) db.exec(readFileSync(`${migrationsDir}/${f}`, 'utf8'));
  class Stmt {
    constructor(public sql: string, public params: unknown[] = []) {}
    bind(...p: unknown[]) {
      p.forEach((v, i) => { if (v === undefined || typeof v === 'boolean') throw new Error(`D1_TYPE_ERROR: bad bind value at ${i + 1} in: ${this.sql.slice(0, 80)}`); });
      return new Stmt(this.sql, p);
    }
    _exec() {
      const st = db.prepare(this.sql);
      if (st.columns().length) return { success: true, results: st.all(...(this.params as any[])).map((r) => ({ ...r })), meta: { changes: 0 } };
      const info = st.run(...(this.params as any[]));
      return { success: true, results: [] as any[], meta: { changes: Number(info.changes) } };
    }
    async first(col?: string) { const r = this._exec().results[0] ?? null; return col ? r?.[col] : r; }
    async all() { return this._exec(); }
    async run() { return this._exec(); }
  }
  return {
    raw: db,
    prepare: (sql: string) => new Stmt(sql),
    async batch(stmts: Stmt[]) {
      db.exec('BEGIN');
      try { const out = stmts.map((s) => s._exec()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  } as any;
}

export function makeR2() {
  const m = new Map<string, { bytes: Uint8Array; type: string }>();
  return {
    store: m,
    async put(k: string, v: Uint8Array, o: any) { m.set(k, { bytes: v, type: o?.httpMetadata?.contentType }); },
    async head(k: string) { const x = m.get(k); return x ? { size: x.bytes.byteLength, httpMetadata: { contentType: x.type } } : null; },
    async get(k: string) { const x = m.get(k); return x ? { body: x.bytes, httpMetadata: { contentType: x.type } } : null; },
    async delete(k: string) { m.delete(k); },
  } as any;
}
