'use strict';

// Seed: the minimum a fresh database needs to boot with correct business values.
//
// Rules:
//  * Idempotent: re-running never duplicates anything.
//  * Non-destructive: existing setting values are kept unless --force is passed,
//    so seeding a live database cannot overwrite the owner's configuration.
//  * No invented data: no users, no services, no prices, no orders. Catalog and
//    accounts come from the owner's own backup (see db/import.js).

const fs = require('node:fs');
const path = require('node:path');
const { createPool, isConfigured } = require('./sada-db-pool');
const { migrate } = require('./sada-db-migrate');

function readConfig(root) {
  try {
    return JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'));
  } catch (_) {
    return {};
  }
}

function seedSettings(config) {
  const settings = {
    'app.name': config.appName || 'صدى العراق',
    'app.version': config.version || '4.2',
    'app.buildId': config.buildId || '',
    'money.currency': config.currency || 'USD',
    'money.accountingExchangeRate': Number(config.exchangeRate) || 1250,
    'money.displayExchangeRate': Number(config.displayExchangeRate) || 1666.6666666666667,
    'money.asiacellRechargeRate': Number(config.asiacellRechargeRate) || 1666.6666666666667,
    'money.fixedRecharge': config.fixedRecharge || 'AsiaCell: 5,000 IQD = 3 USD; wallet accounting unit remains 1 USD = 1,250 IQD',
    'money.rateTable': config.rateTable || [],
    'support.whatsappUrl': config.supportWhatsappUrl || '',
    'support.whatsappNumber': config.supportWhatsappNumber || '',
    'support.telegramChannelUrl': config.telegramChannelUrl || ''
  };
  return settings;
}

async function seed(options = {}) {
  if (!isConfigured() && !options.pool) throw new Error('DATABASE_URL غير مضبوط؛ لا يمكن تشغيل التهيئة.');
  const log = options.log || (line => console.log(line));
  const ownsPool = !options.pool;
  const db = options.pool || createPool({ applicationName: 'sadairaq-seed' });
  try {
    if (!options.skipMigrate) await migrate({ pool: db, log });
    const root = options.root || __dirname;
    const config = readConfig(root);
    const settings = seedSettings(config);
    let inserted = 0, kept = 0;
    for (const [key, value] of Object.entries(settings)) {
      const existing = await db.one('SELECT value FROM settings WHERE key = $1', [key]);
      if (existing && !options.force) { kept++; continue; }
      await db.query(
        `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
        [key, JSON.stringify(value)]
      );
      inserted++;
    }
    log(`[PG_SEED] settings written=${inserted} kept=${kept} (force=${!!options.force})`);
    log('[PG_SEED] لا توجد بيانات مستخدمين أو خدمات مضافة: الكتالوج والحسابات تأتي من نسختك عبر db/import.js');
    return { inserted, kept, settings };
  } finally {
    if (ownsPool && db.close) await db.close();
  }
}

module.exports = { seed, seedSettings };

if (require.main === module) {
  seed({ force: process.argv.includes('--force') })
    .then(() => process.exit(0))
    .catch(error => {
      console.error('[PG_SEED_FAILED]', String(error && error.message || error));
      process.exit(1);
    });
}
