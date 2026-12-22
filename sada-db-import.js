'use strict';

// Import an existing Sada Iraq dataset into PostgreSQL.
//
// Accepted inputs (auto-detected):
//   1. A Sada Iraq backup archive (.zip or .zip.enc) that contains
//      database/sadairaq.sqlite or any *.sqlite / *.db entry.
//   2. A bare SQLite file (sadairaq.sqlite, result.sqlite, ...).
//   3. A JSON export directory (the `data/` folder written by database-backup.js).
//   4. A catalog-only JSON export ({services, categoryMeta, ...} or a backup file
//      that contains those keys).
//
// Guarantees:
//   * Read-only on the source. Nothing in the source file/directory is modified.
//   * Dry run prints, per table, exactly what would be written.
//   * A root this build does not know is reported and refuses the import unless
//     --allow-unmapped is passed, so nothing is silently dropped or guessed.
//   * Verification: per-table counts, a catalog checksum before and after, and an
//     end-to-end "this imported service can actually be ordered" probe.
//
// Usage:
//   node db/import.js --input /path/backup.zip --dry-run
//   node db/import.js --input /path/backup.zip
//   node db/import.js --input /path/data-dir --only users,orders
//   node db/import.js --input /path/catalog.json --allow-unmapped

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createPool, isConfigured } = require('./sada-db-pool');
const { applyChange, ROOTS } = require('./sada-db-project');
const { migrate } = require('./sada-db-migrate');

// legacy file name -> local root path (mirrors server.js LOCAL_JSON_ROOT_MAP)
const FILE_TO_ROOT = {
  'users.json': 'users',
  'orders.json': 'orders',
  'services.json': 'services',
  'category_meta.json': 'categoryMeta',
  'provider_services.json': 'providerServices',
  'free_services.json': 'adminFreeServices',
  'manual_services.json': 'manualServices',
  'free_service_groups.json': 'adminFreeServiceGroups',
  'payments.json': 'payments',
  'notifications.json': 'notifications',
  'user_notifications.json': 'userNotifications',
  'notification_seen.json': 'userNotificationSeen',
  'earn_requests.json': 'earnRequests',
  'balance_ledger.json': 'balanceLedger',
  'discount_ledger.json': 'discountLedger',
  'refunds.json': 'refunds',
  'api_keys.json': 'apiKeys',
  'api_services.json': 'apiServices',
  'api_refills.json': 'apiRefills',
  'email_challenges.json': 'emailChallenges',
  'telegram_order_state.json': 'bots/telegram/orderState',
  'telegram_notifications.json': 'bots/telegram/notifications',
  'provider_failures.json': 'providerFailures',
  'providers.json': 'providers/legacy',
  'providers.runtime.json': 'providers/runtime',
  'settings.json': 'settings',
  'stats_state.json': 'statsState',
  'catalog_recovery.json': 'catalogRecovery',
  'price_changes.json': 'pricing/changes',
  'order_audit_state.json': 'orderAuditState',
  'google_accounts.json': 'googleAccounts',
  'free_service_usage.json': 'freeServiceUsage',
  'push_tokens.json': 'pushTokens',
  'push_notifications.json': 'pushNotifications',
  'chats.json': 'chats',
  'quarantined_provider_services.json': 'quarantinedProviderServices',
  'catalog_settings.json': 'catalogSettings',
  'translations.json': 'translations'
};
const ROOT_TO_FILE = Object.fromEntries(Object.entries(FILE_TO_ROOT).map(([file, root]) => [root, file]));

const CATALOG_ROOTS = ['services', 'categoryMeta', 'adminFreeServices', 'manualServices', 'providerServices', 'catalogSettings'];
const KNOWN_ROOTS = new Set(Object.keys(ROOTS));

// ---------------------------------------------------------------------------
// source readers
// ---------------------------------------------------------------------------
function parseValue(row) {
  if (row.kind === 'object') return {};
  if (row.kind === 'array') return [];
  if (row.kind === 'null') return null;
  try { return JSON.parse(row.value); } catch (_) { return null; }
}

function rebuildTree(rows, rootPath) {
  const root = {};
  for (const row of rows) {
    if (row.path === rootPath) {
      if (row.kind === 'object') continue;
      return parseValue(row);
    }
    const relative = row.path.slice(rootPath.length + 1);
    const parts = relative.split('/');
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cursor[part] || typeof cursor[part] !== 'object') cursor[part] = {};
      cursor = cursor[part];
    }
    cursor[parts[parts.length - 1]] = parseValue(row);
  }
  return root;
}

function readSqliteTree(filename) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='rtdb_nodes'").get();
    if (!hasTable) {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name);
      throw new Error('الملف لا يحتوي جدول rtdb_nodes (جداول: ' + tables.join(', ') + '). تأكد أنه sadairaq.sqlite من هذا المشروع.');
    }
    const rows = db.prepare("SELECT path, kind, value FROM rtdb_nodes WHERE instr(path,'/')=0 ORDER BY path").all();
    if (!rows.length && fs.existsSync(filename + '-wal')) {
      console.warn('[PG_IMPORT_WAL_NOTICE] الملف فارغ والبيانات في ' + filename + '-wal. خذ النسخة بـ LOCAL_DB.backupTo() أو أوقف الخدمة قبل النسخ.');
    }
    const roots = {};
    for (const row of rows) {
      const rootPath = String(row.path || '');
      if (!rootPath || rootPath.startsWith('system/')) continue;
      const tree = db.prepare("SELECT path, kind, value FROM rtdb_nodes WHERE path=? OR (path>=? AND path<?) ORDER BY path")
        .all(rootPath, rootPath + '/', rootPath + '0');
      roots[rootPath] = rebuildTree(tree, rootPath);
    }
    return roots;
  } finally {
    try { db.close(); } catch (_) {}
  }
}

function readJsonDir(dataDir) {
  const roots = {};
  for (const [file, root] of Object.entries(FILE_TO_ROOT)) {
    const full = path.join(dataDir, file);
    if (!fs.existsSync(full)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
      if (file === 'users.json' && parsed && typeof parsed === 'object' && parsed.users) roots[root] = parsed.users;
      else roots[root] = parsed;
    } catch (error) {
      console.warn('[PG_IMPORT_SKIP_FILE]', file, String(error && error.message || error).slice(0, 120));
    }
  }
  return roots;
}

function readCatalogJson(file) {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const roots = {};
  const map = {
    services: 'services',
    categoryMeta: 'categoryMeta',
    categories: 'categoryMeta',
    providerServices: 'providerServices',
    adminFreeServices: 'adminFreeServices',
    freeServices: 'adminFreeServices',
    manualServices: 'manualServices',
    catalogSettings: 'catalogSettings'
  };
  for (const [key, value] of Object.entries(parsed || {})) {
    const root = map[key];
    if (root && value && typeof value === 'object') roots[root] = value;
  }
  return roots;
}

function extractArchive(inputFile, log) {
  const { unzipEntries, decryptArchive } = require('./restore-database-backup');
  const raw = fs.readFileSync(inputFile);
  const zip = decryptArchive(raw);
  const entries = unzipEntries(zip);
  const isMap = entries instanceof Map;
  const names = isMap ? [...entries.keys()] : Object.keys(entries);
  const read = name => (isMap ? entries.get(name) : entries[name]);
  log('[PG_IMPORT_ARCHIVE] entries: ' + names.join(', '));
  const sqliteName = names.find(name => /(^|\/)sadairaq\.sqlite$/.test(name))
    || names.find(name => /\.(sqlite|db)$/i.test(name));
  if (!sqliteName) throw new Error('الأرشيف لا يحتوي ملف SQLite (sadairaq.sqlite).');
  const tmp = path.join(os.tmpdir(), 'sada-import-' + crypto.randomBytes(6).toString('hex') + '.sqlite');
  fs.writeFileSync(tmp, read(sqliteName));
  log('[PG_IMPORT_ARCHIVE] extracted ' + sqliteName + ' -> ' + tmp);
  return { file: tmp, cleanup: () => { try { fs.rmSync(tmp, { force: true }); } catch (_) {} } };
}

function detectInput(input, log) {
  const stat = fs.statSync(input);
  if (stat.isDirectory()) return { kind: 'json-dir', roots: readJsonDir(input) };
  const lower = input.toLowerCase();
  if (lower.endsWith('.zip') || lower.endsWith('.zip.enc')) {
    const extracted = extractArchive(input, log);
    try { return { kind: 'archive', roots: readSqliteTree(extracted.file), cleanup: extracted.cleanup }; }
    catch (error) { extracted.cleanup(); throw error; }
  }
  if (lower.endsWith('.sqlite') || lower.endsWith('.db')) return { kind: 'sqlite', roots: readSqliteTree(input) };
  if (lower.endsWith('.json')) return { kind: 'catalog-json', roots: readCatalogJson(input) };
  throw new Error('نوع الملف غير معروف. المدعوم: .zip / .zip.enc / .sqlite / .db / مجلد JSON / ملف كتالوج JSON.');
}

// ---------------------------------------------------------------------------
// counting / checksums
// ---------------------------------------------------------------------------
function countRows(root, value) {
  if (root === 'chats' && value && typeof value === 'object') {
    return Object.values(value).reduce((sum, thread) => sum + (thread && typeof thread === 'object' ? Object.keys(thread).length : 0), 0);
  }
  if (Array.isArray(value)) return value.length;
  if (value && typeof value === 'object') return Object.keys(value).length;
  return 1;
}

const SOURCE_OF_ROOT = { services: 'services', adminFreeServices: 'free', manualServices: 'manual', providerServices: 'provider' };

function normalizeRate(value) {
  const n = Number(value);
  return Number.isFinite(n) && n !== 0 ? n.toFixed(6) : '';
}

function catalogChecksum(roots) {
  const rows = [];
  for (const root of Object.keys(SOURCE_OF_ROOT)) {
    const value = roots[root];
    if (!value || typeof value !== 'object') continue;
    for (const [key, row] of Object.entries(value)) {
      if (!row || typeof row !== 'object') continue;
      const category = row.category || (Array.isArray(row.categories) ? row.categories[0] : '') || '';
      rows.push([SOURCE_OF_ROOT[root], key, String(row.name || ''), normalizeRate(row.rate ?? row.price ?? row.pricePer1000), String(category)].join('|'));
    }
  }
  rows.sort();
  return { count: rows.length, sha256: crypto.createHash('sha256').update(rows.join('\n')).digest('hex') };
}

async function catalogChecksumFromDb(db) {
  const rows = await db.many(`SELECT source, id, name, coalesce(rate_per_1000, price_units) AS rate, coalesce(category_name, '') AS category
                                FROM catalog_services ORDER BY source, id`);
  const lines = rows.map(row => [row.source, row.id, String(row.name || ''), normalizeRate(row.rate), String(row.category || '')].join('|'));
  lines.sort();
  return { count: rows.length, sha256: crypto.createHash('sha256').update(lines.join('\n')).digest('hex') };
}

// ---------------------------------------------------------------------------
// verification
// ---------------------------------------------------------------------------
const TABLE_CHECKS = [
  ['users', 'SELECT count(*)::int AS n FROM users'],
  ['orders', 'SELECT count(*)::int AS n FROM orders'],
  ['payments', 'SELECT count(*)::int AS n FROM payments'],
  ['refunds', 'SELECT count(*)::int AS n FROM refunds'],
  ['balanceLedger', 'SELECT count(*)::int AS n FROM wallet_ledger'],
  ['apiKeys', 'SELECT count(*)::int AS n FROM api_keys'],
  ['services', "SELECT count(*)::int AS n FROM catalog_services WHERE source='services'"],
  ['adminFreeServices', "SELECT count(*)::int AS n FROM catalog_services WHERE source='free'"],
  ['manualServices', "SELECT count(*)::int AS n FROM catalog_services WHERE source='manual'"],
  ['providerServices', "SELECT count(*)::int AS n FROM catalog_services WHERE source='provider'"],
  ['categoryMeta', 'SELECT count(*)::int AS n FROM catalog_categories'],
  ['chats', 'SELECT count(*)::int AS n FROM support_messages'],
  ['notifications', 'SELECT count(*)::int AS n FROM notifications']
];

async function verifyCounts(db, roots, report) {
  const verified = {};
  for (const [root, sql] of TABLE_CHECKS) {
    if (!(root in roots)) continue;
    const row = await db.one(sql);
    const expected = report[root] ? report[root].rows : 0;
    const actual = row ? Number(row.n) : 0;
    verified[root] = { expected, actual, ok: actual >= expected };
  }
  return verified;
}

/**
 * End-to-end orderability probe: uses the same conditions the order path applies
 * (service exists, active, publicly visible, with a rate and quantity bounds) and
 * then proves the row can be written by inserting and rolling back an order.
 */
async function verifyOrderable(db, options = {}) {
  const serviceId = options.serviceId || null;
  const service = serviceId
    ? await db.one('SELECT * FROM catalog_services WHERE id = $1', [serviceId])
    : await db.one(`SELECT * FROM catalog_services
                     WHERE active AND public_visible AND coalesce(rate_per_1000, price_units) > 0
                     ORDER BY created_at NULLS LAST, id LIMIT 1`);
  if (!service) return { ok: false, reason: 'no-orderable-service', message: 'لا توجد خدمة نشطة قابلة للطلب في قاعدة البيانات بعد الاستيراد.' };
  const qty = Math.max(Number(service.min_qty) || 1, 1);
  const problems = [];
  if (!service.active) problems.push('الخدمة غير نشطة');
  if (!service.public_visible) problems.push('الخدمة غير ظاهرة للعملاء');
  if (!(Number(service.rate_per_1000) > 0 || Number(service.price_units) > 0)) problems.push('لا يوجد سعر');
  if (service.min_qty !== null && qty < Number(service.min_qty)) problems.push('الحد الأدنى للكمية غير صالح');
  if (service.max_qty !== null && qty > Number(service.max_qty)) problems.push('الكمية تتجاوز الحد الأقصى');
  if (problems.length) return { ok: false, reason: 'service-not-orderable', serviceId: service.id, problems };
  const orderId = 'probe_' + crypto.randomBytes(6).toString('hex');
  try {
    await db.tx(async client => {
      await client.query(
        `INSERT INTO orders (id, username, service_id, service_name, quantity, link, status, charge_units, charge_iqd, extra)
         VALUES ($1, '__probe__', $2, $3, $4, 'https://example.invalid/probe', 'pending', $5, $6, '{}'::jsonb)`,
        [orderId, service.id, service.name, qty, Number(service.rate_per_1000) || 0, (Number(service.rate_per_1000) || 0) * 1250]
      );
      const check = await client.query('SELECT 1 FROM orders WHERE id = $1', [orderId]);
      if (!check.rowCount) throw new Error('probe insert not visible inside the transaction');
      throw Object.assign(new Error('__probe_rollback__'), { probeRollback: true });
    });
  } catch (error) {
    if (!error.probeRollback) return { ok: false, reason: 'order-probe-failed', error: String(error && error.message || error).slice(0, 200) };
  }
  return { ok: true, serviceId: service.id, serviceName: service.name, quantity: qty, rate: Number(service.rate_per_1000) || null };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function importData(options = {}) {
  const log = options.log || (line => console.log(line));
  const input = options.input || options.sqlite || options.dataDir;
  if (!input) throw new Error('حدد --input <ملف أو مجلد>.');
  if (!fs.existsSync(input)) throw new Error('المسار غير موجود: ' + input);
  const source = detectInput(input, log);
  const roots = source.roots;
  try {
    const report = {};
    const unknown = [];
    for (const [root, value] of Object.entries(roots)) {
      report[root] = { rows: countRows(root, value), known: KNOWN_ROOTS.has(root) };
      if (!KNOWN_ROOTS.has(root)) unknown.push(root);
    }
    const catalogBefore = catalogChecksum(roots);
    log('[PG_IMPORT_SOURCE] kind=' + source.kind + ' roots=' + Object.keys(roots).length);
    for (const [root, info] of Object.entries(report)) {
      log('  ' + (info.known ? '·' : '?') + ' ' + root + ': ' + info.rows + ' rows');
    }
    if (unknown.length) {
      log('[PG_IMPORT_UNKNOWN_ROOTS] ' + unknown.join(', '));
      if (!options.allowUnmapped) {
        throw new Error('جذور غير معروفة لهذا الإصدار: ' + unknown.join(', ') + '. لم نستورد شيئاً. أعد التشغيل مع --allow-unmapped لحفظها كوثائق خام دون تفسير.');
      }
    }
    log('[PG_IMPORT_CATALOG_CHECKSUM_BEFORE] ' + JSON.stringify(catalogBefore));
    if (options.dryRun) return { dryRun: true, kind: source.kind, report, unknownRoots: unknown, catalogBefore };
    if (!isConfigured() && !options.pool) throw new Error('DATABASE_URL غير مضبوط؛ لا يمكن الاستيراد.');

    const ownsPool = !options.pool;
    const db = options.pool || createPool({ applicationName: 'sadairaq-import' });
    try {
      if (!options.skipMigrate) await migrate({ pool: db, log });
      const only = options.only ? new Set(String(options.only).split(',').map(s => s.trim()).filter(Boolean)) : null;
      let applied = 0;
      for (const [root, value] of Object.entries(roots)) {
        if (only && !only.has(root)) continue;
        if (value === null || value === undefined) continue;
        await db.tx(async client => {
          await applyChange(client, { op: 'set', path: root, value });
        });
        applied++;
        log('[PG_IMPORT_ROOT] ' + root + ': ' + report[root].rows + ' rows');
      }
      const verified = await verifyCounts(db, roots, report);
      const catalogAfter = await catalogChecksumFromDb(db);
      const orderProbe = await verifyOrderable(db, { serviceId: options.serviceId });
      log('[PG_IMPORT_VERIFY] ' + JSON.stringify(verified));
      log('[PG_IMPORT_CATALOG_CHECKSUM_AFTER] ' + JSON.stringify(catalogAfter));
      log('[PG_IMPORT_ORDER_PROBE] ' + JSON.stringify(orderProbe));
      const failed = Object.entries(verified).filter(([, v]) => !v.ok);
      if (failed.length) log('[PG_IMPORT_WARN] جداول أقل من المصدر: ' + failed.map(([k]) => k).join(', '));
      const catalogOk = catalogBefore.count === catalogAfter.count && catalogBefore.sha256 === catalogAfter.sha256;
      if (!catalogOk) log('[PG_IMPORT_WARN] عدد الخدمات في القاعدة (' + catalogAfter.count + ') لا يطابق المصدر (' + catalogBefore.count + ').');
      return { roots: applied, report, verified, catalogBefore, catalogAfter, orderProbe, catalogOk };
    } finally {
      if (ownsPool && db.close) await db.close();
    }
  } finally {
    if (typeof source.cleanup === 'function') source.cleanup();
  }
}

module.exports = { importData, readSqliteTree, readJsonDir, readCatalogJson, detectInput, catalogChecksum, catalogChecksumFromDb, verifyOrderable, FILE_TO_ROOT, ROOT_TO_FILE };

if (require.main === module) {
  const args = process.argv.slice(2);
  const get = name => {
    const index = args.indexOf(name);
    return index >= 0 ? args[index + 1] : null;
  };
  importData({
    input: get('--input'),
    sqlite: get('--sqlite'),
    dataDir: get('--data-dir'),
    only: get('--only'),
    serviceId: get('--service'),
    allowUnmapped: args.includes('--allow-unmapped'),
    dryRun: args.includes('--dry-run')
  })
    .then(result => {
      console.log('[PG_IMPORT_DONE]', JSON.stringify(result).slice(0, 1600));
      process.exit(0);
    })
    .catch(error => {
      console.error('[PG_IMPORT_FAILED]', String(error && error.message || error));
      process.exit(1);
    });
}
