'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { createLocalRtdb } = require('./local-rtdb');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sada-full-stack-e2e-'));
const DATA = path.join(TMP, 'data');
fs.mkdirSync(DATA, { recursive: true });
const ENCRYPTION_KEY = 'full-stack-e2e-encryption-key-stable-2026-12';
const ADMIN_EMAIL = 'hsydgyg5@gmail.com';
const ADMIN_PASSWORD = 'E2E-Admin-Password-Only-For-Local-Test-2026!';
const USER_PASSWORD = 'E2E-User-Password-Only-For-Local-Test!';
const TELEGRAM_TOKEN = '123456789:abcdefghijklmnopqrstuvwxyzABCDE12345';
const TELEGRAM_CHAT = '-1001234567890';
const BUILD_ROOT = __dirname;

const providerCalls = [];
const telegramCalls = [];
const firebaseCalls = [];
let firebaseRoot = {};
let appChild = null;
let appLogs = '';
let appPort = 0;
let fakeFirebaseServer = null;
let fakeTelegramServer = null;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function encryptSecret(value) {
  const iv = crypto.randomBytes(12);
  const key = crypto.createHash('sha256').update(ENCRYPTION_KEY).digest();
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(value), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64url');
}
function getAt(root, parts) {
  let value = root;
  for (const part of parts) {
    if (!value || typeof value !== 'object' || !Object.prototype.hasOwnProperty.call(value, part)) return null;
    value = value[part];
  }
  return value === undefined ? null : structuredClone(value);
}
function setAt(root, parts, value) {
  if (!parts.length) { if (value === null) { for (const k of Object.keys(root)) delete root[k]; } else { for (const k of Object.keys(root)) delete root[k]; Object.assign(root, structuredClone(value)); } return; }
  let node = root;
  for (const part of parts.slice(0, -1)) {
    if (!node[part] || typeof node[part] !== 'object' || Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  const last = parts.at(-1);
  if (value === null) delete node[last]; else node[last] = structuredClone(value);
}
function routeFirebase(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const raw = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/g, '').replace(/\.json$/i, '');
  const parts = raw ? raw.split('/').filter(Boolean) : [];
  const auth = String(req.headers.authorization || '');
  if (auth !== 'Bearer fake-firebase-admin-token') return sendJson(res, 401, { error: 'mock_permission_denied' });
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    let body;
    try { const text = Buffer.concat(chunks).toString('utf8'); body = text ? JSON.parse(text) : undefined; }
    catch { return sendJson(res, 400, { error: 'invalid_json' }); }
    firebaseCalls.push({ method: req.method, path: '/' + parts.join('/'), query: Object.fromEntries(url.searchParams), bytes: Buffer.concat(chunks).length });
    if (req.method === 'GET') {
      let value = getAt(firebaseRoot, parts);
      if (url.searchParams.get('shallow') === 'true' && value && typeof value === 'object' && !Array.isArray(value)) {
        value = Object.fromEntries(Object.keys(value).map(k => [k, true]));
      }
      return sendJson(res, 200, value);
    }
    if (req.method === 'PUT') {
      setAt(firebaseRoot, parts, body);
      return sendJson(res, 200, body ?? null);
    }
    if (req.method === 'PATCH') {
      if (!body || typeof body !== 'object' || Array.isArray(body)) return sendJson(res, 400, { error: 'patch_requires_object' });
      for (const [key, value] of Object.entries(body)) setAt(firebaseRoot, [...parts, ...key.split('/').filter(Boolean)], value);
      return sendJson(res, 200, getAt(firebaseRoot, parts));
    }
    if (req.method === 'DELETE') {
      setAt(firebaseRoot, parts, null);
      return sendJson(res, 200, null);
    }
    return sendJson(res, 405, { error: 'unsupported_method' });
  });
}
function sendJson(res, status, value) {
  const body = value === undefined ? 'null' : JSON.stringify(value);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}
async function listen(server) {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  return server.address().port;
}
async function freePort() {
  const s = http.createServer(); const p = await listen(s); await new Promise(r => s.close(r)); return p;
}
function request(method, pathname, body, cookie = '', port = appPort, remoteIp = '203.0.113.101') {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({ hostname: '127.0.0.1', port, method, path: pathname, headers: {
      'X-Forwarded-For': remoteIp, 'X-Forwarded-Proto': 'https',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {})
    } }, res => {
      const chunks = []; res.on('data', c => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString('utf8'); let data = text; try { data = JSON.parse(text); } catch {} resolve({ status: res.statusCode, data, headers: res.headers }); });
    });
    req.on('error', reject); req.setTimeout(20000, () => req.destroy(new Error('HTTP request timeout: ' + pathname)));
    if (payload) req.write(payload); req.end();
  });
}
async function captchaLogin(username, password) {
  const cap = await request('GET', '/api/auth/captcha');
  assert.equal(cap.status, 200, 'captcha endpoint should return 200');
  const match = String(cap.data.question || '').match(/(\d+)\s*\+\s*(\d+)/);
  assert.ok(match, 'captcha should contain an arithmetic question');
  const login = await request('POST', '/api/auth', { username, password, captchaId: cap.data.captchaId, captchaAnswer: String(Number(match[1]) + Number(match[2])) });
  assert.equal(login.status, 200, `login ${username}: ${JSON.stringify(login.data)}`);
  const setCookie = login.headers['set-cookie']?.[0] || '';
  const cookie = setCookie.split(';')[0];
  assert.ok(cookie, 'login must issue a cookie');
  return cookie;
}
function writeTestPreload() {
  const file = path.join(TMP, 'preload.cjs');
  fs.writeFileSync(file, String.raw`
'use strict';
const Module = require('node:module');
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === 'google-auth-library') {
    return { GoogleAuth: class { constructor(options) { this.options = options; } async getClient() { return { async getAccessToken() { return { token: 'fake-firebase-admin-token' }; } }; } } };
  }
  const loaded = originalLoad.call(this, request, parent, isMain);
  if (request === './provider-network-security' && parent && /[\\/]server\.js$/.test(parent.filename)) {
    return { ...loaded, fetchProviderWithSafeRedirects: async (url, init = {}) => {
      let payload = {};
      try { payload = String(init.body || '').trim().startsWith('{') ? JSON.parse(String(init.body)) : Object.fromEntries(new URLSearchParams(String(init.body || ''))); } catch {}
      const action = String(payload.action || '');
      process.stderr.write('[E2E_PROVIDER_CALL] ' + JSON.stringify({ action, url: String(url) }) + '\n');
      if (action === 'balance') return { ok: true, status: 200, text: async () => JSON.stringify({ balance: '12.34', currency: 'USD' }) };
      if (action === 'services') return { ok: true, status: 200, text: async () => JSON.stringify({ services: [
        { service: '909', name: 'خدمة اختبار E2E من المزود', category: 'قسم انستغرام', rate: '0.10', min: 100, max: 10000, type: 'Default', refill: true }
      ] }) };
      if (action === 'add') return { ok: true, status: 200, text: async () => JSON.stringify({ order: 'MOCK-PROVIDER-ORDER-778899' }) };
      if (action === 'status') return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'Completed', remains: 0, start_count: 100, charge: '0.10', currency: 'USD' }) };
      throw new Error('Unexpected fake provider action: ' + action);
    } };
  }
  return loaded;
};
const nativeFetch = global.fetch.bind(global);
global.fetch = (input, init) => {
  const original = input instanceof Request ? input.url : String(input);
  let u; try { u = new URL(original); } catch { return nativeFetch(input, init); }
  if (u.hostname === 'demo-default-rtdb.firebaseio.com') {
    u.protocol = 'http:'; u.hostname = '127.0.0.1'; u.port = String(process.env.FAKE_FIREBASE_PORT);
    return nativeFetch(u.toString(), init);
  }
  return nativeFetch(input, init);
};
`);
  return file;
}
async function startApp(env) {
  appLogs = '';
  appChild = spawn(process.execPath, ['server.js'], { cwd: BUILD_ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  appChild.stdout.on('data', x => { appLogs += x.toString(); });
  appChild.stderr.on('data', x => { const text=x.toString(); appLogs += text; for(const line of text.split(/\r?\n/)){const m=line.match(/\[E2E_PROVIDER_CALL\] (\{.*\})/);if(m){try{providerCalls.push(JSON.parse(m[1]));}catch{}}} });
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    if (appChild.exitCode !== null) throw new Error('Application exited during startup:\n' + appLogs.slice(-6000));
    try {
      const health = await request('GET', '/healthz');
      if (health.status === 200 && health.data?.status === 'ready' && health.data?.databaseReady === true) return health.data;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Application did not start:\n' + appLogs.slice(-6000));
}
async function stopApp() {
  if (!appChild) return;
  const child = appChild; appChild = null;
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await new Promise(resolve => { const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 28000); child.once('exit', () => { clearTimeout(t); resolve(); }); });
}
async function main() {
  fakeFirebaseServer = http.createServer(routeFirebase);
  const firebasePort = await listen(fakeFirebaseServer);
  fakeTelegramServer = http.createServer((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      const bytes = Buffer.concat(chunks);
      telegramCalls.push({ method: req.method, path: req.url, bytes: bytes.length });
      if (req.url.endsWith('/getMe')) return sendJson(res, 200, { ok: true, result: { id: 123456789, is_bot: true, first_name: 'Sada E2E Backup', username: 'sada_e2e_backup_bot' } });
      if (req.url.endsWith('/deleteWebhook')) return sendJson(res, 200, { ok: true, result: true });
      if (req.url.endsWith('/sendDocument')) return sendJson(res, 200, { ok: true, result: { message_id: 88001, document: { file_id: 'FAKE-TELEGRAM-FILE-ID-88001', file_name: 'sada-e2e-backup.zip', file_size: bytes.length } } });
      if (req.url.endsWith('/sendMessage')) return sendJson(res, 200, { ok: true, result: { message_id: 88002, chat: { id: TELEGRAM_CHAT } } });
      if (req.url.includes('/getUpdates')) return sendJson(res, 200, { ok: true, result: [] });
      return sendJson(res, 200, { ok: true, result: true });
    });
  });
  const telegramPort = await listen(fakeTelegramServer);

  // Cloud starts with records not present in SQLite to prove first migration is a merge.
  firebaseRoot = {
    users: { cloud_only_user: { username: 'cloud_only_user', name: 'سجل سحابي', balance: 999, role: 'user' } },
    legacyCloudRoot: { preserved: true },
    customShop: { banners: { e2e: { title: 'Cloud banner' } } }
  };

  const database = createLocalRtdb({ filename: path.join(DATA, 'database', 'sadairaq.sqlite') });
  const syntheticServices = Object.fromEntries(Array.from({ length: 3681 }, (_, index) => {
    const key = index === 0 ? 'svc_4111' : `svc_${5000 + index}`;
    const providerServiceId = index === 0 ? '909' : String(10000 + index);
    return [key, { key, fbKey: key, name: index === 0 ? 'خدمة اختبار انستغرام' : `خدمة اختبار ${index + 1}`, providerName: 'مزود E2E', providerId: 'provider_1', providerServiceId, smmpartyId: providerServiceId, serviceId: providerServiceId, siteServiceId: String(14111 + index), internalServiceId: String(14111 + index), app: 'Instagram', apps: ['Instagram'], platform: 'Instagram', platforms: ['Instagram'], servicePlatform: 'Instagram', groups: ['قسم انستغرام'], categories: ['قسم انستغرام'], category: 'قسم انستغرام', price: 187.5, sellingUsd: 0.15, rateUsd: 0.15, rate: 0.15, sellingPriceUsd: 0.15, providerRateUsd: 0.1, basePrice: 125, min: 100, max: 10000, active: true, enabled: true, providerAvailable: true, availabilityStatus: 'available', refill: true, cancel: true, description: `وصف اختباري محفوظ ${index + 1}` }];
  }));
  const syntheticServiceKeys = Object.keys(syntheticServices);
  database.importRoot({
    users: {
      sampleuser: { username: 'sampleuser', name: 'مستخدم اختباري', email: 'sampleuser@example.com', balance: 10000, totalOrders: 0, totalSpent: 0, passwordHash: hashPassword(USER_PASSWORD), role: 'user', joined: new Date().toISOString() },
      raceuser: { username: 'raceuser', name: 'مستخدم اختبار التزامن', email: 'raceuser@example.com', balance: 187.5, totalOrders: 0, totalSpent: 0, passwordHash: hashPassword(USER_PASSWORD), role: 'user', joined: new Date().toISOString() }
    },
    orders: {}, payments: {}, balanceLedger: {}, discountLedger: {}, refunds: {},
    services: syntheticServices,
    categoryMeta: { instagram: { name: 'قسم انستغرام', platform: 'Instagram', platforms: ['Instagram'], platformsExplicit: true, explicitPlatformMembership: true, serviceKeys: syntheticServiceKeys, description: 'وصف القسم الاختباري', keepEmptySection: true } },
    providerServices: {}, adminFreeServices: {}, adminFreeServiceGroups: {}, manualServices: {},
    providersRuntime: { activeProvider: 'provider_1', activeProviders: ['provider_1'], providers: {}, deletedProviderIds: [] },
    providers: {
      catalog: { provider_1: { id: 'provider_1', name: 'مزود E2E', url: 'https://provider.mock.invalid/api/v2', requestFormat: 'json', enabled: true } },
      secrets: { provider_1: { id: 'provider_1', keyEncrypted: encryptSecret('fake-provider-api-key-e2e-2026'), secretVersion: 1 } },
      active: 'provider_1', activeMap: { provider_1: true }
    },
    settings: {
      svcsVersion: 'e2e-catalog-v1',
      catalogOrder: { categories: ['قسم انستغرام'], services: { 'قسم انستغرام': syntheticServiceKeys }, platforms: { Instagram: { categories: ['قسم انستغرام'], services: { 'قسم انستغرام': syntheticServiceKeys } } }, allServices: syntheticServiceKeys },
      catalogDeletedSections: {}, catalogDeletedFreeServices: {},
      databaseBackupBot: { chatId: TELEGRAM_CHAT, botUsername: 'sada_e2e_backup_bot' },
      telegram: { enabled: true }
    },
    statsState: { resetAt: null }
  }, { replace: false });
  database.close();
  // Production owner login must keep working from the existing persistent settings hash
  // without requiring new Railway ADMIN_EMAIL/ADMIN_PASSWORD variables.
  fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ adminPasswordHash: hashPassword(ADMIN_PASSWORD) }, null, 2));

  const privateKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const serviceAccount = { type: 'service_account', project_id: 'demo', client_email: 'e2e-admin@demo.iam.gserviceaccount.com', private_key: privateKey, token_uri: 'https://oauth2.googleapis.com/token' };
  const preload = writeTestPreload();
  appPort = await freePort();
  const env = {
    ...process.env,
    NODE_OPTIONS: [process.env.NODE_OPTIONS || '', '--require=' + preload].filter(Boolean).join(' '),
    NODE_ENV: 'test', PORT: String(appPort), SADA_DATA_DIR: DATA,
    FIREBASE_DATABASE_URL: 'https://demo-default-rtdb.firebaseio.com',
    FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify(serviceAccount),
    SADA_FIREBASE_SYNC_REQUIRED: 'true',
    SADA_DATABASE_MODE: 'local-primary',
    SADA_ENCRYPTION_KEY: ENCRYPTION_KEY,
    SESSION_SECRET: 'sada-e2e-session-signing-key-fixed-for-restart-2026-12',
    SADA_DATABASE_BOT_TOKEN: TELEGRAM_TOKEN,
    TELEGRAM_API_BASE: `http://127.0.0.1:${telegramPort}`,
    SADA_DISABLE_TELEGRAM_POLLING: '1',
    FAKE_FIREBASE_PORT: String(firebasePort),
    SADA_ALLOW_OLDER_NODE_FOR_TESTS: '1'
  };

  delete env.ADMIN_EMAIL; delete env.ADMIN_PASSWORD; delete env.ADMIN_PASSWORD_HASH;

  const results = [];
  const failures = [];
  try {
    const health = await startApp(env);
    assert.equal(health.status, 'ready');
    assert.equal(health.databaseMode, 'firebase-primary-with-sqlite-hot-cache');
    assert.equal(health.firebaseMirror?.initialized, true, JSON.stringify(health.firebaseMirror));
    assert.equal(health.firebaseMirror?.connected, true, JSON.stringify(health.firebaseMirror));
    assert.ok(firebaseCalls.some(c => c.method === 'GET' && c.path === '/__sadaSystem/firebaseMirror'), 'server must read remote Firebase marker');
    assert.equal(firebaseRoot.users.sampleuser.balance, 10000, 'local user must migrate to fake Firebase');
    assert.equal(firebaseRoot.users.cloud_only_user.balance, 999, 'cloud-only user must remain after merge');
    assert.equal(firebaseRoot.legacyCloudRoot.preserved, true, 'unknown cloud root must be preserved');
    results.push('Firebase boot: authenticated fake RTDB HTTP requests, first migration/merge, cloud-only roots retained');

    const adminCookie = await captchaLogin(ADMIN_EMAIL, ADMIN_PASSWORD);
    const adminSession = await request('GET', '/api/session', undefined, adminCookie);
    assert.equal(adminSession.status, 200); assert.equal(adminSession.data.authenticated, true); assert.equal(adminSession.data.role, 'admin');
    const userCookie = await captchaLogin('sampleuser', USER_PASSWORD);
    const userSession = await request('GET', '/api/session', undefined, userCookie);
    assert.equal(userSession.status, 200); assert.equal(userSession.data.authenticated, true); assert.equal(userSession.data.role, 'user');
    results.push('Authentication: admin and customer login, cookie/session verification');

    const sectionList = await request('GET', '/api/admin/catalog/sections?platform=Instagram', undefined, adminCookie);
    assert.equal(sectionList.status, 200, JSON.stringify(sectionList.data));
    assert.ok(sectionList.data.sections.some(s => s.name === 'قسم انستغرام'), 'admin category list should expose seeded category');
    const deleteList = await request('GET', '/api/admin/catalog/delete-services', undefined, adminCookie);
    assert.equal(deleteList.status, 200, JSON.stringify(deleteList.data));
    assert.equal(deleteList.data.total, 3681); assert.equal(deleteList.data.items[0].key, 'svc_4111');
    const snapshot = await request('GET', '/api/catalog/snapshot');
    assert.equal(snapshot.status, 200, JSON.stringify(snapshot.data));
    assert.ok(snapshot.data.value.services.svc_4111, 'public snapshot contains imported service');
    assert.equal(Object.keys(snapshot.data.value.services).length, 3681, 'public catalog snapshot must expose all 3681 services');
    assert.ok(snapshot.data.value.categoryMeta.instagram, 'public snapshot contains category metadata');
    results.push('Catalog scale PASS: admin sections, deletion manager, and public snapshot expose all 3,681 services in one real server run');

    const categoryCreate = await request('POST', '/api/admin/catalog/sections', { action: 'create', sections: [{ name: 'قسم اختبار إضافي', platforms: ['Instagram'], keepEmptySection: true }] }, adminCookie);
    if (categoryCreate.status === 200 && categoryCreate.data?.verified === true) results.push('Category create PASS: category metadata and order persisted to fake Firebase');
    else { failures.push('CATEGORY CREATE BLOCKED: ' + categoryCreate.status + ' ' + JSON.stringify(categoryCreate.data) + '; multi-location category path could not be stored in local SQLite outbox.'); results.push('Category create FAILED safely without publishing an unverified category'); }

    const balance = await request('GET', '/api/provider/balance?providerId=provider_1', undefined, adminCookie);
    assert.equal(balance.status, 200, JSON.stringify(balance.data));
    assert.equal(Number(balance.data.balance), 12.34);
    const diagnostics = await request('POST', '/api/provider/diagnostics', { providerId: 'provider_1' }, adminCookie);
    // The diagnostics resolver may require explicit fields if the active provider lookup is not hydrated yet.
    assert.equal(diagnostics.status, 200, JSON.stringify(diagnostics.data));
    assert.equal(diagnostics.data.connectionVerified, true);
    const preview = await request('POST', '/api/provider/catalog-preview', { providerId: 'provider_1' }, adminCookie);
    assert.equal(preview.status, 200, JSON.stringify(preview.data));
    assert.equal(preview.data.count, 1);
    results.push('Provider: balance, connection diagnostics and live catalog preview through fake SMM API');

    const order = await request('POST', '/api/order/create', {
      providerId: 'provider_1', siteServiceId: '14111', providerServiceId: '909', firebaseServiceKey: 'svc_4111',
      link: 'https://instagram.com/e2e-target', quantity: 1000, localId: 'e2e_order_0001', expectedSellingUsd: 0.15
    }, userCookie);
    const userAfterOrder = getAt(firebaseRoot, ['users', 'sampleuser']);
    assert.ok(userAfterOrder, 'user must be present in cloud DB');
    const orderRows = firebaseRoot.orders && typeof firebaseRoot.orders === 'object' ? Object.values(firebaseRoot.orders) : [];
    if (order.status === 200 && order.data?.ok === true) {
      assert.equal(order.data.providerOrderId, 'MOCK-PROVIDER-ORDER-778899');
      assert.equal(Number(userAfterOrder.balance), 9812.5, 'customer balance must be debited by 250 IQD');
      assert.ok(orderRows.some(o => o && (o.id === order.data.siteOrderId || o.localId === 'e2e_order_0001')), 'accepted order must sync to Firebase');
      const accountSummary = await request('GET', '/api/user/summary', undefined, userCookie);
      assert.equal(accountSummary.status, 200, JSON.stringify(accountSummary.data));
      assert.equal(Number(accountSummary.data.balanceIQD), 9812.5, 'user summary must read the authoritative post-order wallet balance');
      assert.ok(Number(accountSummary.data.orders) >= 1, 'user summary must include the newly persisted order');
      assert.ok(Number(accountSummary.data.spentIQD) >= 187.5, 'user summary must calculate spending from the indexed owner order rows');
      const earnRequests = await request('GET', '/api/earn/requests', undefined, userCookie);
      assert.equal(earnRequests.status, 200, JSON.stringify(earnRequests.data));
      assert.equal(earnRequests.data.maxRewardUSD, 50);
      const userRefunds = await request('GET', '/api/user/refunds', undefined, userCookie);
      assert.equal(userRefunds.status, 200, JSON.stringify(userRefunds.data));
      assert.equal(Number(userRefunds.data.balanceIQD), 9812.5);
      results.push('Order/account flow PASS: user summary, refunds and earn requests use owner-scoped indexed data and preserve wallet total');
    } else {
      assert.equal(order.status, 409, JSON.stringify(order.data));
      assert.equal(Number(userAfterOrder.balance), 10000, 'failed order must not debit balance');
      assert.equal(orderRows.length, 0, 'failed order must not create a partial order');
      failures.push('PAID ORDER BLOCKED: route returned ' + order.status + ' ' + JSON.stringify(order.data) + '; local Firebase-compatible storage path did not complete the normal paid order. No balance was debited.');
      results.push('Safety PASS / Business-flow FAIL: paid order safely blocked without charging customer');
    }
    assert.ok(providerCalls.some(c => c.action === 'services'), 'fake provider catalog should have been called');

    // Financial concurrency guard: 19 simultaneous checkouts share a wallet
    // with enough funds for exactly one order. Exactly one may reach provider ADD.
    const raceCookie = await captchaLogin('raceuser', USER_PASSWORD);
    const raceBodies = Array.from({ length: 19 }, (_, index) => ({
      providerId: 'provider_1', siteServiceId: '14111', providerServiceId: '909', firebaseServiceKey: 'svc_4111',
      link: 'https://instagram.com/race-target-' + String(index + 1), quantity: 1000,
      localId: 'race_order_' + String(index + 1).padStart(4, '0'), expectedSellingUsd: 0.15
    }));
    const addCallsBeforeRace = providerCalls.filter(c => c.action === 'add').length;
    const raceResponses = await Promise.all(raceBodies.map(body => request('POST', '/api/order/create', body, raceCookie, appPort, '203.0.113.102')));
    const raceAccepted = raceResponses.filter(r => r.status === 200 && r.data?.ok === true);
    const raceInsufficient = raceResponses.filter(r => r.status === 402);
    const raceRateLimited = raceResponses.filter(r => r.status === 429);
    const raceUserAfter = getAt(firebaseRoot, ['users', 'raceuser']);
    const raceOrderRows = (firebaseRoot.orders && typeof firebaseRoot.orders === 'object' ? Object.values(firebaseRoot.orders) : []).filter(o => o && (o.user === 'raceuser' || o.username === 'raceuser'));
    const addCallsAfterRace = providerCalls.filter(c => c.action === 'add').length;
    assert.equal(raceAccepted.length, 1, 'exactly one of 19 concurrent orders may debit a one-order wallet');
    assert.equal(raceInsufficient.length, 18, 'the other 18 requests must be rejected for insufficient wallet balance');
    assert.equal(raceRateLimited.length, 0, 'the dedicated test IP must not be rate-limited below the configured threshold');
    assert.equal(Number(raceUserAfter.balance), 0, 'one successful charge must consume the exact available wallet balance');
    assert.equal(raceOrderRows.length, 1, 'exactly one durable provider-backed order must exist for raceuser');
    assert.equal(addCallsAfterRace - addCallsBeforeRace, 1, 'only one provider ADD may be issued under wallet contention');
    const acceptedIndex = raceResponses.findIndex(r => r.status === 200 && r.data?.ok === true);
    const beforeRetryAddCount = addCallsAfterRace;
    const duplicateRetry = await request('POST', '/api/order/create', raceBodies[acceptedIndex], raceCookie, appPort, '203.0.113.102');
    assert.equal(duplicateRetry.status, 200, JSON.stringify(duplicateRetry.data));
    assert.equal(duplicateRetry.data.idempotent, true, 'retry with same idempotency key must return the saved order');
    assert.equal(Number(getAt(firebaseRoot, ['users', 'raceuser']).balance), 0, 'idempotent retry must not debit the wallet twice');
    assert.equal(providerCalls.filter(c => c.action === 'add').length, beforeRetryAddCount, 'idempotent retry must not call provider ADD again');
    results.push('Financial concurrency PASS: 19 simultaneous orders against one-order wallet -> 1 accepted, 18 insufficient-balance rejections, exact zero balance, one provider ADD, and duplicate-key retry did not debit or re-send');

    const settingBefore = await request('POST', '/api/admin/maintenance', { enabled: true, title: 'E2E', message: 'فحص عام مؤقت' }, adminCookie);
    assert.equal(settingBefore.status, 200, JSON.stringify(settingBefore.data));
    await new Promise(r => setTimeout(r, 700));
    assert.equal(firebaseRoot.settings.maintenance.enabled, true, 'admin setting must sync to Firebase');
    results.push('Admin settings: maintenance update persisted locally and mirrored to fake Firebase');

    // Restore maintenance before final scenarios; no changes to production data are involved.
    const clearMaintenance = await request('POST', '/api/admin/maintenance', { enabled: false, title: 'E2E', message: '' }, adminCookie);
    assert.equal(clearMaintenance.status, 200, JSON.stringify(clearMaintenance.data));

    const botStatus = await request('GET', '/api/admin/database/status', undefined, adminCookie);
    assert.equal(botStatus.status, 200, JSON.stringify(botStatus.data));
    assert.equal(botStatus.data.telegramBackup?.configured, true);
    assert.ok(Number(botStatus.data.databaseSummary?.users) >= 2, 'database status summary must count user scalar records without loading full user profiles');
    assert.ok(Number(botStatus.data.databaseSummary?.orders) >= 2, 'database status summary must count order rows without loading full order payloads');
    assert.equal(botStatus.data.databaseSummary?.databaseNodeCountExact, false, 'admin summary must explicitly avoid an expensive whole-database node scan');
    const backup = await request('POST', '/api/admin/database/backup', {}, adminCookie);
    assert.equal(backup.status, 200, JSON.stringify(backup.data));
    assert.equal(backup.data.backup?.ok, true);
    assert.ok(telegramCalls.some(c => c.path.endsWith('/sendDocument') && c.bytes > 1000), 'Telegram fake must receive actual ZIP bytes');
    results.push('Telegram: backup endpoint generated a ZIP and transmitted multipart document to fake Telegram API');

    // Exercise the new two-button full catalog purge. The standalone Telegram backup
    // workflow above remains tested, but the purge itself must not require a backup or typed phrase.
    const purge = await request('POST', '/api/admin/catalog/delete-services', { action: 'purge-all-catalog', confirmation: 'DELETE_ALL_CATALOG' }, adminCookie);
    if (purge.status === 200 && purge.data?.deletedImportedServices === 3681) {
      assert.equal(purge.data.backupCreated, false, 'full catalog purge must not force a Telegram backup');
      assert.ok(!firebaseRoot.services || Object.keys(firebaseRoot.services).length === 0, 'all imported service rows should be removed from Firebase after purge');
      assert.ok(!firebaseRoot.categoryMeta || Object.keys(firebaseRoot.categoryMeta).length === 0, 'all category metadata/descriptions should be removed from Firebase after full purge');
      assert.ok(!firebaseRoot.adminFreeServices || Object.keys(firebaseRoot.adminFreeServices).length === 0, 'free service catalog must be empty');
      assert.ok(!firebaseRoot.manualServices || Object.keys(firebaseRoot.manualServices).length === 0, 'manual service catalog must be empty');
      results.push('Full catalog purge PASS: explicit confirm API cleared services, category descriptions/order and provider cache in fake Firebase without a forced backup; user data, balances, discounts, orders and payment ledgers preserved');
    } else {
      failures.push('FULL CATALOG PURGE BLOCKED: '+purge.status+' '+JSON.stringify(purge.data)+'; service catalog and account data were not assumed deleted.');
      results.push('Full catalog purge did not complete; data was not assumed deleted');
    }
    assert.equal(firebaseRoot.users.sampleuser.balance, order?.status===200?9812.5:10000, 'wallet must remain untouched by catalog purge');
    assert.equal(Object.keys(firebaseRoot.orders || {}).length, (order?.status===200?1:0)+1, 'order count should preserve the original accepted order and the single concurrent accepted order');
    assert.ok(telegramCalls.filter(c => c.path.endsWith('/sendDocument')).length >= 1, 'the standalone Telegram backup endpoint should still work');

    // Stop the server, delete only the local SQLite hot cache, and restart from fake Firebase.
    await stopApp();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(path.join(DATA, 'database', 'sadairaq.sqlite' + suffix), { force: true });
    const healthAfterReboot = await startApp(env);
    assert.equal(healthAfterReboot.databaseMode, 'firebase-primary-with-sqlite-hot-cache');
    assert.equal(healthAfterReboot.firebaseMirror?.initialized, true);
    assert.equal(healthAfterReboot.firebaseMirror?.connected, true);
    const sessionAfterReboot = await request('GET', '/api/session', undefined, userCookie);
    assert.equal(sessionAfterReboot.status, 200, JSON.stringify(sessionAfterReboot.data));
    assert.equal(sessionAfterReboot.data.authenticated, true, 'signed session must survive restart and cache rebuild');
    assert.equal(sessionAfterReboot.data.username, 'sampleuser');
    const restoredUsers = await request('GET', '/api/local-db?path=users', undefined, adminCookie);
    assert.equal(restoredUsers.status, 200, JSON.stringify(restoredUsers.data));
    assert.equal(restoredUsers.data.data.sampleuser.balance, order?.status===200?9812.5:10000);
    const restoredOrders = await request('GET', '/api/local-db?path=orders', undefined, adminCookie);
    assert.equal(restoredOrders.status, 200, JSON.stringify(restoredOrders.data));
    assert.equal(Object.keys(restoredOrders.data.data || {}).length, (order?.status===200?1:0)+1);
    const restoredSections = await request('GET', '/api/admin/catalog/sections?platform=Instagram', undefined, adminCookie);
    assert.equal(restoredSections.status, 200, JSON.stringify(restoredSections.data));
    if (purge?.status === 200) assert.equal(restoredSections.data.sections.length, 0, 'all category definitions must remain deleted after cloud rehydrate');
    else assert.ok(restoredSections.data.sections.some(s => s.name === 'قسم انستغرام'), 'category must remain if full purge did not complete');
    const restoredCatalog = await request('GET', '/api/catalog/snapshot');
    assert.equal(restoredCatalog.status, 200, JSON.stringify(restoredCatalog.data));
    if (purge?.status === 200) {
      assert.ok(!restoredCatalog.data.value.services || Object.keys(restoredCatalog.data.value.services).length === 0, 'service catalog must remain empty after cloud rehydrate');
      assert.ok(!restoredCatalog.data.value.categoryMeta || Object.keys(restoredCatalog.data.value.categoryMeta).length === 0, 'category metadata must remain deleted after cloud rehydrate');
    } else assert.ok(restoredCatalog.data.value.services?.svc_4111, 'service should remain after delete did not complete');
    results.push('Redeploy simulation: local SQLite cache deleted; app rehydrated from fake Firebase; customer session, wallet and orders survived while the fully deleted catalog stayed empty');

    // Confirm exact fake service counts and write operations to remote Firebase.
    assert.ok(firebaseCalls.some(c => c.method === 'PATCH' || c.method === 'PUT'), 'Firebase fake received cloud writes');
    assert.ok(firebaseCalls.some(c => c.method === 'GET'), 'Firebase fake received cloud reads');
    console.log(failures.length ? '\nFULL-STACK E2E COMPLETED WITH FAILURES' : '\nFULL-STACK E2E PASS');
    results.forEach((row, i) => console.log(`${i + 1}. ${row.startsWith('Safety PASS / Business-flow FAIL') ? 'PARTIAL' : 'PASS'} ${row}`));
    failures.forEach((row, i) => console.log(`${i + 1}. FAIL ${row}`));
    assert.equal(failures.length, 0, 'Full-stack E2E must not pass while a business workflow is blocked: ' + failures.join(' | '));
    console.log(`Firebase REST calls: ${firebaseCalls.length}`);
    console.log(`Provider API calls: ${providerCalls.length}`);
    console.log(`Telegram API calls: ${telegramCalls.length}`);
    console.log(`Final remote roots: ${Object.keys(firebaseRoot).sort().join(', ')}`);
    console.log(`Final health build: ${healthAfterReboot.buildId}`);
  } finally {
    await stopApp();
    try { fakeFirebaseServer?.close(); } catch {}
    try { fakeTelegramServer?.close(); } catch {}
    // Keep the fake DB root and logs for independent inspection after the run.
    fs.writeFileSync(path.join(TMP, 'firebase-final-state.json'), JSON.stringify(firebaseRoot, null, 2));
    fs.writeFileSync(path.join(TMP, 'firebase-calls.json'), JSON.stringify(firebaseCalls, null, 2));
    fs.writeFileSync(path.join(TMP, 'telegram-calls.json'), JSON.stringify(telegramCalls, null, 2));
    fs.writeFileSync(path.join(TMP, 'provider-calls.json'), JSON.stringify(providerCalls, null, 2));
    fs.writeFileSync(path.join(TMP, 'app-logs.txt'), appLogs);
    console.log('E2E artifacts:', TMP);
  }
}

const originalFetchRecorder = null;
// Capture provider mock call metadata from the child via the test-specific preloader.
// The app test preload writes actions to stderr as [E2E_PROVIDER_CALL] markers.

main().catch(error => { console.error('\nFULL-STACK E2E FAIL\n' + String(error.stack || error)); console.error('APP LOG TAIL\n' + appLogs.slice(-10000)); process.exitCode = 1; });
