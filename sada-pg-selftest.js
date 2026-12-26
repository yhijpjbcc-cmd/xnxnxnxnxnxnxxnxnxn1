'use strict';

// PostgreSQL layer self-test.
//
// Runs the real schema, migrations, projection, repositories, hydration and the
// importer against an in-process PostgreSQL (PGlite) so the SQL is exercised
// without a server. PGlite is a dev-only dependency:
//
//   npm i --no-save @electric-sql/pglite
//   npm run pg:selftest
//
// Exits 0 with "SKIP" when PGlite is not installed.

const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');

const ROOT = __dirname;

function makeLocalDb(name) {
  const { createLocalRtdb } = require(path.join(ROOT, 'local-rtdb'));
  const file = path.join(os.tmpdir(), 'sada-selftest-' + name + '-' + crypto.randomBytes(4).toString('hex') + '.sqlite');
  return { db: createLocalRtdb({ filename: file }), file };
}

async function makePool() {
  let PGlite;
  try { ({ PGlite } = require('@electric-sql/pglite')); }
  catch (_) { return null; }
  const lite = await PGlite.create();
  const run = async (text, params) => {
    if (params && params.length) return lite.query(text, params);
    const statements = String(text).trim().split(';').filter(s => s.trim());
    if (statements.length > 1) { await lite.exec(String(text)); return { rows: [], rowCount: 0 }; }
    return lite.query(text, params);
  };
  return {
    query: run,
    async one(text, params) { const r = await run(text, params); return (r.rows && r.rows[0]) || null; },
    async many(text, params) { const r = await run(text, params); return r.rows || []; },
    async tx(fn) {
      await lite.exec('BEGIN');
      try { const out = await fn({ query: run }); await lite.exec('COMMIT'); return out; }
      catch (error) { try { await lite.exec('ROLLBACK'); } catch (_) {} throw error; }
    },
    async ping() { const r = await lite.query('select 1 as ok'); return { ok: r.rows[0].ok === 1 }; },
    stats() { return { configured: true, total: 1, idle: 1, waiting: 0 }; },
    async close() { await lite.close(); }
  };
}

const checks = [];
function check(name, fn) {
  checks.push({ name, fn });
}

check('migrations apply once and are idempotent', async ctx => {
  const { migrate } = require(path.join(ROOT, 'sada-db-migrate'));
  const first = await migrate({ pool: ctx.pool, log: () => {} });
  assert.equal(first.applied.length, 1);
  const second = await migrate({ pool: ctx.pool, log: () => {} });
  assert.equal(second.applied.length, 0);
});

check('seed writes money settings and never invents catalog', async ctx => {
  const { seed } = require(path.join(ROOT, 'sada-db-seed'));
  const result = await seed({ pool: ctx.pool, root: ROOT, skipMigrate: true, log: () => {} });
  assert.ok(result.inserted >= 5);
  const rate = await ctx.pool.one("SELECT value FROM settings WHERE key = 'money.accountingExchangeRate'");
  assert.equal(Number(rate.value), 1250);
  const services = await ctx.pool.one('SELECT count(*)::int AS n FROM catalog_services');
  assert.equal(Number(services.n), 0);
});

check('writes through the app seam land in real tables', async ctx => {
  const { createPostgresStore } = require(path.join(ROOT, 'sada-db-store'));
  const local = makeLocalDb('write');
  const store = createPostgresStore({ pool: ctx.pool, db: local.db, logger: { info() {}, error() {} } });
  store.attach(local.db);
  local.db.set('users/ali', { username: 'ali', name: 'علي', email: 'ali@example.com', balance: 3750, role: 'user', createdAt: '2026-12-01T00:00:00Z' });
  local.db.set('orders/o-1', { id: 'o-1', user: 'ali', serviceId: 's1', quantity: 500, status: 'pending', chargeIQD: 7500, createdAt: '2026-12-02T00:00:00Z' });
  local.db.set('categoryMeta/cat1', { name: 'متابعين', platform: 'Instagram', platforms: ['Instagram'] });
  local.db.set('services/s1', { id: 's1', name: '1000 متابع', category: 'متابعين', categories: ['متابعين'], platform: 'Instagram', rate: 3.25, price: 0.00325, min: 100, max: 5000, enabled: true, active: true, hidden: false, publicVisible: true, profitMargin: 15 });
  local.db.set('services/s-hidden', { id: 's-hidden', name: 'خدمة مخفية', category: 'متابعين', platform: 'Instagram', rate: 8.5, price: 0.0085, min: 100, max: 5000, enabled: false, active: false, hidden: true, publicVisible: false });
  local.db.set('chats/ali/m1', { user: 'ali', from: 'user', message: 'مرحبا', createdAt: '2026-12-03T00:00:00Z' });
  local.db.set('settings', { waUrl: 'https://wa.me/1' });
  const flushed = await store.flush();
  assert.equal(flushed.ok, true, JSON.stringify(flushed));
  assert.equal(flushed.pending, 0);
  const user = await ctx.pool.one("SELECT balance_units, email FROM users WHERE username = 'ali'");
  assert.equal(Number(user.balance_units), 3750);
  const wallet = await ctx.pool.one("SELECT balance_units FROM wallets WHERE username = 'ali'");
  assert.equal(Number(wallet.balance_units), 3750);
  const order = await ctx.pool.one("SELECT username, charge_iqd FROM orders WHERE id = 'o-1'");
  assert.equal(order.username, 'ali');
  assert.equal(Number(order.charge_iqd), 7500);
  const service = await ctx.pool.one("SELECT name, rate_per_1000, price_units, active, public_visible, extra FROM catalog_services WHERE id = 's1'");
  assert.equal(service.name, '1000 متابع');
  assert.equal(Number(service.rate_per_1000), 3.25);
  assert.equal(Number(service.price_units), 0.00325);
  assert.equal(service.active, true);
  assert.equal(service.public_visible, true);
  assert.equal(service.extra.profitMargin, 15);
  const hidden = await ctx.pool.one("SELECT active, public_visible, rate_per_1000 FROM catalog_services WHERE id = 's-hidden'");
  assert.equal(hidden.active, false);
  assert.equal(hidden.public_visible, false);
  assert.equal(Number(hidden.rate_per_1000), 8.5);
  const msg = await ctx.pool.one("SELECT body FROM support_messages WHERE chat_id = 'ali'");
  assert.equal(msg.body, 'مرحبا');
  ctx.store = store;
  ctx.local = local;
});

check('repositories answer the hot queries', async ctx => {
  const { createRepository } = require(path.join(ROOT, 'sada-db-repo'));
  const repo = createRepository(ctx.pool);
  const orders = await repo.listOrders({ limit: 10 });
  assert.equal(orders.orders.length, 1);
  const dash = await repo.dashboard();
  assert.equal(Number(dash.users), 1);
  assert.equal(Number(dash.orders), 1);
  assert.equal(Number(dash.pending_orders), 1);
  const raw = await repo.rawOrders({ limit: 10 });
  assert.equal(raw.length, 1);
  assert.equal(raw[0].id, 'o-1');
  const counts = await repo.countOrders({});
  assert.equal(counts, 1);
  const services = await repo.listServices({ publicOnly: true });
  assert.equal(services.services.length, 1);
  assert.equal(services.services[0].id, 's1');
  assert.equal(Number(services.services[0].rate_per_1000), 3.25);
});

check('a fresh cache hydrates back to the exact records', async ctx => {
  const { createPostgresStore } = require(path.join(ROOT, 'sada-db-store'));
  const fresh = makeLocalDb('hydrate');
  const store = createPostgresStore({ pool: ctx.pool, db: fresh.db, logger: { info() {}, error() {} } });
  store.attach(fresh.db);
  const boot = await store.bootstrap({});
  assert.equal(boot.direction, 'postgres-to-local');
  const users = fresh.db.get('users');
  assert.equal(users.ali.email, 'ali@example.com');
  assert.equal(Number(users.ali.balance), 3750);
  const orders = fresh.db.get('orders');
  assert.equal(orders['o-1'].chargeIQD, 7500);
  const services = fresh.db.get('services');
  assert.equal(services.s1.rate, 3.25);
  assert.equal(services.s1.price, 0.00325);
  assert.equal(services.s1.profitMargin, 15);
  assert.equal(services['s-hidden'].enabled, false);
  assert.equal(services['s-hidden'].hidden, true);
  const chats = fresh.db.get('chats');
  assert.equal(chats.ali.m1.message, 'مرحبا');
  const settings = fresh.db.get('settings');
  assert.equal(settings.waUrl, 'https://wa.me/1');
});

check('import accepts a legacy SQLite tree, verifies, and probes an order', async ctx => {
  const { importData } = require(path.join(ROOT, 'sada-db-import'));
  const legacy = makeLocalDb('legacy');
  legacy.db.set('users/olduser', { username: 'olduser', name: 'قديم', balance: 1000, email: 'old@example.com' });
  legacy.db.set('categoryMeta/oldcat', { name: 'قديم', platform: 'Instagram' });
  legacy.db.set('services/old-service', { id: 'old-service', name: 'خدمة قديمة', category: 'قديم', platform: 'Instagram', rate: 2.5, min: 100, max: 10000 });
  legacy.db.set('orders/old-order', { id: 'old-order', user: 'olduser', serviceId: 'old-service', quantity: 100, status: 'completed', chargeIQD: 2500 });
  legacy.db.close ? legacy.db.close() : null;

  const dry = await importData({ input: legacy.file, dryRun: true, log: () => {} });
  assert.equal(dry.dryRun, true);
  assert.ok(dry.report.users.rows >= 1);
  assert.equal(dry.report.services.rows, 1);

  const result = await importData({ input: legacy.file, pool: ctx.pool, skipMigrate: true, log: () => {} });
  assert.equal(result.verified.users.actual >= result.verified.users.expected, true);
  assert.equal(result.catalogOk, true);
  assert.equal(result.orderProbe.ok, true, JSON.stringify(result.orderProbe));
  const imported = await ctx.pool.one("SELECT name FROM catalog_services WHERE id = 'old-service'");
  assert.equal(imported.name, 'خدمة قديمة');
});

check('empty PostgreSQL catalog clears stale cached services', async ctx => {
  const { createPostgresStore } = require(path.join(ROOT, 'sada-db-store'));
  await ctx.pool.query("DELETE FROM catalog_services WHERE source = 'services'");
  const fresh = makeLocalDb('empty-catalog');
  fresh.db.set('services/stale-local-only', { id: 'stale-local-only', name: 'بيانات قديمة', rate: 99, enabled: true });
  const store = createPostgresStore({ pool: ctx.pool, db: fresh.db, logger: { info() {}, error() {} } });
  store.attach(fresh.db);
  const boot = await store.bootstrap({});
  assert.equal(boot.direction, 'postgres-to-local');
  assert.deepEqual(fresh.db.get('services') || {}, {});
});

check('an unmapped root refuses the import instead of guessing', async ctx => {
  const { importData } = require(path.join(ROOT, 'sada-db-import'));
  const legacy = makeLocalDb('unknown');
  legacy.db.set('totallyUnknownRoot/x', { a: 1 });
  await assert.rejects(
    () => importData({ input: legacy.file, pool: ctx.pool, skipMigrate: true, log: () => {} }),
    /جذور غير معروفة/
  );
});

(async () => {
  const pool = await makePool();
  if (!pool) {
    console.log('[PG_SELFTEST] SKIP — @electric-sql/pglite غير مثبت (npm i --no-save @electric-sql/pglite).');
    process.exit(0);
  }
  const ctx = { pool };
  let failed = 0;
  for (const item of checks) {
    try {
      await item.fn(ctx);
      console.log('PASS ' + item.name);
    } catch (error) {
      failed++;
      console.error('FAIL ' + item.name + ': ' + String(error && error.message || error).slice(0, 400));
    }
  }
  await pool.close();
  console.log(failed ? '[PG_SELFTEST] FAILED ' + failed + ' of ' + checks.length : '[PG_SELFTEST] PASSED ' + checks.length + ' checks');
  process.exit(failed ? 1 : 0);
})();
