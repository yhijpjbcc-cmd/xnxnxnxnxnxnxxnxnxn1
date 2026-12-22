'use strict';

// Facade for the Postgres layer.
//
//   const pg = require('./db');
//   const database = await pg.init({ db: LOCAL_DB });   // store attached + bootstrapped
//   database.store.flush(); database.repo.listOrders({...}); database.status();
//
// Everything is optional: if DATABASE_URL is absent, isConfigured() is false and
// the application keeps its previous storage behaviour.

const { createPool, isConfigured, connectionString } = require('./sada-db-pool');
const { createPostgresStore } = require('./sada-db-store');
const { createRepository } = require('./sada-db-repo');
const { migrate } = require('./sada-db-migrate');

let singleton = null;

async function init(options = {}) {
  if (singleton) return singleton;
  if (!isConfigured()) return null;
  const log = options.logger || console;
  const pool = createPool({ applicationName: 'sadairaq-r29' });
  const store = createPostgresStore({ pool, db: options.db || null, logger: log, scheduleMs: options.scheduleMs, flushTimeoutMs: options.flushTimeoutMs });
  const repo = createRepository(pool);
  let migration = null;
  try {
    migration = await migrate({ pool, log: line => log.info(line) });
  } catch (error) {
    log.error('[PG_MIGRATION_FAILED]', String(error && error.message || error).slice(0, 240));
    throw error;
  }
  singleton = {
    pool,
    store,
    repo,
    migration,
    connectionString: connectionString(),
    async bootstrap(rootPaths) {
      if (options.db) {
        store.attach(options.db);
        return store.bootstrap({ rootPaths });
      }
      return null;
    },
    async health() {
      const ping = await pool.ping();
      return { ...ping, store: store.status() };
    },
    async close() {
      try { await store.shutdown(); } catch (_) {}
      singleton = null;
    }
  };
  return singleton;
}

function get() {
  return singleton;
}

module.exports = { init, get, isConfigured, createPool, createPostgresStore, createRepository };
