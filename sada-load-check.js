'use strict';

// Load sanity check for Sada Iraq.
//
//   node scripts/load-check.js --base http://127.0.0.1:3000
//   node scripts/load-check.js --base http://127.0.0.1:3000 --concurrency 40 --duration 15
//   node scripts/load-check.js --base ... --user KING --password '...' --write
//
// What it measures: every request's latency per route, then p50/p95/p99 and the
// error count. It exits non-zero when p95 exceeds --max-p95 (default 400 ms) or
// when more than 1% of requests fail, so "the site does not stutter" is a check
// that can fail instead of an opinion.
//
// It only uses Node's standard library and the server's own public HTTP surface.

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { URL } = require('node:url');

function arg(name, fallback) {
  const index = process.argv.indexOf('--' + name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  return value === undefined || value.startsWith('--') ? true : value;
}

const BASE = String(arg('base', process.env.LOAD_BASE || 'http://127.0.0.1:3000'));
const CONCURRENCY = Math.max(1, Number(arg('concurrency', 20)));
const DURATION_S = Math.max(1, Number(arg('duration', 10)));
const MAX_P95 = Number(arg('max-p95', 400));
const WRITE = !!arg('write', false);
const SERVICE_ID = arg('service', null);
const USERNAME = arg('user', null);
const PASSWORD = arg('password', null);
const ADMIN_USER = arg('admin-user', null);
const ADMIN_PASSWORD = arg('admin-password', null);

function request(urlString, options = {}, body = null) {
  return new Promise((resolve, reject) => {
    const url = new URL(urlString);
    const lib = url.protocol === 'https:' ? https : http;
    const started = process.hrtime.bigint();
    const req = lib.request({
      hostname: url.hostname,
      port: url.port,
      path: url.pathname + url.search,
      method: options.method || 'GET',
      headers: { ...(options.headers || {}), ...(body ? { 'content-length': Buffer.byteLength(body) } : {}) },
      timeout: 30000
    }, res => {
      let size = 0;
      res.on('data', chunk => { size += chunk.length; });
      res.on('end', () => {
        const ms = Number(process.hrtime.bigint() - started) / 1e6;
        resolve({ status: res.statusCode, ms, size, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    if (body) req.write(body);
    req.end();
  });
}

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

async function login(base, username, password) {
  const captcha = await request(base + '/api/auth/captcha');
  const cookieHeader = [].concat(captcha.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
  // The captcha answer is not derivable from the id, so a scripted login needs an
  // account without captcha. When that is not available we simply skip auth routes.
  const question = '';
  return { cookie: cookieHeader, question };
}

async function main() {
  const routes = [
    { name: 'GET /healthz', path: '/healthz' },
    { name: 'GET /api/config', path: '/api/config' },
    { name: 'GET /api/catalog/version', path: '/api/catalog/version' },
    { name: 'GET /api/catalog/snapshot', path: '/api/catalog/snapshot' },
    { name: 'GET /api/settings', path: '/api/settings' },
    { name: 'GET / (html)', path: '/' }
  ];
  if (ADMIN_USER && ADMIN_PASSWORD) {
    routes.push({ name: 'GET /api/admin/orders', path: '/api/admin/orders?limit=100', auth: 'admin' });
    routes.push({ name: 'GET /api/admin/dashboard', path: '/api/admin/dashboard', auth: 'admin' });
    routes.push({ name: 'GET /api/admin/stats', path: '/api/admin/stats', auth: 'admin' });
    routes.push({ name: 'GET /api/admin/users-directory', path: '/api/admin/users-directory', auth: 'admin' });
  }

  console.log('[LOAD_CHECK] base=' + BASE + ' concurrency=' + CONCURRENCY + ' duration=' + DURATION_S + 's write=' + WRITE);
  const warm = await request(BASE + '/healthz').catch(() => null);
  if (!warm || warm.status !== 200) {
    console.error('[LOAD_CHECK_FAILED] /healthz is not ready: ' + (warm ? 'HTTP ' + warm.status : 'connection failed'));
    process.exit(2);
  }

  const stats = new Map();
  const record = (name, ms, status) => {
    const row = stats.get(name) || { name, times: [], errors: 0, count: 0, statuses: new Map() };
    row.times.push(ms);
    row.count++;
    if (status >= 400) row.errors++;
    row.statuses.set(status, (row.statuses.get(status) || 0) + 1);
    stats.set(name, row);
  };

  const deadline = Date.now() + DURATION_S * 1000;
  const worker = async () => {
    while (Date.now() < deadline) {
      for (const route of routes) {
        try {
          const res = await request(BASE + route.path);
          record(route.name, res.ms, res.status);
        } catch (error) {
          record(route.name, 30000, 599);
        }
      }
      if (WRITE && SERVICE_ID) {
        const body = JSON.stringify({ localId: 'load_' + crypto.randomBytes(6).toString('hex'), siteServiceId: SERVICE_ID, serviceId: SERVICE_ID, quantity: 100, link: 'https://example.invalid/load' });
        try {
          const res = await request(BASE + '/api/order/create', { method: 'POST', headers: { 'Content-Type': 'application/json' } }, body);
          record('POST /api/order/create', res.ms, res.status);
        } catch (_) { record('POST /api/order/create', 30000, 599); }
      }
    }
  };

  const startedAt = Date.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const elapsed = (Date.now() - startedAt) / 1000;

  let failed = false;
  const summary = [];
  for (const row of stats.values()) {
    row.times.sort((a, b) => a - b);
    const p50 = percentile(row.times, 50), p95 = percentile(row.times, 95), p99 = percentile(row.times, 99);
    const avg = row.times.reduce((a, b) => a + b, 0) / row.times.length;
    const errorRate = row.count ? row.errors / row.count : 0;
    summary.push({ route: row.name, count: row.count, rps: Number((row.count / elapsed).toFixed(1)), p50: Number(p50.toFixed(1)), p95: Number(p95.toFixed(1)), p99: Number(p99.toFixed(1)), avg: Number(avg.toFixed(1)), errors: row.errors, statuses: Object.fromEntries(row.statuses) });
    if (p95 > MAX_P95 || errorRate > 0.01) failed = true;
  }
  summary.sort((a, b) => b.p95 - a.p95);
  console.log('[LOAD_CHECK_RESULT]');
  console.table ? console.table(summary.map(row => ({ route: row.route, count: row.count, rps: row.rps, p50: row.p50, p95: row.p95, p99: row.p99, errors: row.errors }))) : console.log(summary);
  console.log('[LOAD_CHECK_JSON] ' + JSON.stringify({ base: BASE, concurrency: CONCURRENCY, durationSeconds: Number(elapsed.toFixed(1)), maxP95: MAX_P95, summary }));
  console.log(failed ? '[LOAD_CHECK_VERDICT] FAIL — p95 above ' + MAX_P95 + 'ms or errors above 1%' : '[LOAD_CHECK_VERDICT] PASS — p95 within ' + MAX_P95 + 'ms and errors under 1%');
  process.exit(failed ? 1 : 0);
}

main().catch(error => {
  console.error('[LOAD_CHECK_ERROR]', String(error && error.stack || error));
  process.exit(2);
});
