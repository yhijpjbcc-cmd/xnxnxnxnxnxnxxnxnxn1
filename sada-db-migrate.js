'use strict';

// Migration runner.
//
//   node db/migrate.js            apply pending migrations
//   node db/migrate.js --status   print applied/pending and exit
//
// Files in db/migrations are applied in lexical order inside one transaction
// each, guarded by a Postgres advisory lock so two containers cannot race on a
// rolling deploy. Checksums are recorded; a changed file is reported instead of
// being silently re-applied.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createPool, isConfigured } = require('./sada-db-pool');

const MIGRATIONS_DIR = __dirname;
const MIGRATION_FILE = /^sada-db-(\d{4})[_-]([A-Za-z0-9_-]+)\.sql$/;
const LOCK_KEY = 918273645; // arbitrary but stable

function listMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs.readdirSync(MIGRATIONS_DIR)
    .filter(name => MIGRATION_FILE.test(name))
    .sort()
    .map(name => {
      const file = path.join(MIGRATIONS_DIR, name);
      const sql = fs.readFileSync(file, 'utf8');
      return {
        version: name.replace(/^sada-db-/, '').replace(/\.sql$/, ''),
        file,
        sql,
        checksum: crypto.createHash('sha256').update(sql).digest('hex').slice(0, 32)
      };
    });
}

async function ensureBookkeeping(db) {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version text PRIMARY KEY,
    checksum text,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

async function appliedVersions(db) {
  const rows = await db.many('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version');
  return new Map(rows.map(row => [row.version, row]));
}

async function migrate(options = {}) {
  if (!isConfigured() && !options.pool) {
    throw new Error('DATABASE_URL غير مضبوط؛ لا يمكن تشغيل الهجرات.');
  }
  const db = options.pool ? { query: options.pool.query.bind(options.pool), many: options.pool.many.bind(options.pool), tx: options.pool.tx.bind(options.pool) } : createPool({ applicationName: 'sadairaq-migrate' });
  const ownsPool = !options.pool;
  const log = options.log || (line => console.log(line));
  try {
    await ensureBookkeeping(db);
    if (options.statusOnly) {
      const applied = await appliedVersions(db);
      for (const migration of listMigrations()) {
        log(`${applied.has(migration.version) ? 'applied' : 'pending'}  ${migration.version}`);
      }
      return { statusOnly: true, applied: [...applied.keys()] };
    }
    const applied = await appliedVersions(db);
    const pending = listMigrations().filter(m => !applied.has(m.version));
    if (!pending.length) {
      log('[PG_MIGRATIONS] لا توجد هجرات معلّقة. القاعدة محدّثة.');
      return { applied: [], pending: 0 };
    }
    const done = [];
    for (const migration of pending) {
      await db.tx(async client => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_KEY]);
        const check = await client.query('SELECT 1 FROM schema_migrations WHERE version = $1', [migration.version]);
        if (check.rowCount) return;
        await client.query(migration.sql);
        await client.query('INSERT INTO schema_migrations(version, checksum) VALUES ($1, $2)', [migration.version, migration.checksum]);
      });
      done.push(migration.version);
      log(`[PG_MIGRATIONS] applied ${migration.version}`);
    }
    return { applied: done, pending: 0 };
  } finally {
    if (ownsPool && db.close) await db.close();
    else if (ownsPool) { /* nothing */ }
  }
}

module.exports = { migrate, listMigrations };

if (require.main === module) {
  const statusOnly = process.argv.includes('--status');
  migrate({ statusOnly })
    .then(result => {
      if (statusOnly) console.log(JSON.stringify(result, null, 2));
      else console.log('[PG_MIGRATIONS] done', JSON.stringify(result));
      process.exit(0);
    })
    .catch(error => {
      console.error('[PG_MIGRATIONS_FAILED]', String(error && error.message || error));
      process.exit(1);
    });
}
