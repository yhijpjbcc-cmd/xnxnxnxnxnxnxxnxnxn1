'use strict';

// Durable store: PostgreSQL is the source of truth, the in-process SQLite tree is
// a rebuildable read cache.
//
// This module sits exactly where the Firebase mirror used to sit:
//
//   app -> readJSON/writeJSON -> LOCAL_DB (sync, in-memory speed)
//                                    |
//                                    +-> journal row (same SQLite write)
//                                            |
//                                            +-> flush() -> Postgres (transaction)
//
// Reads never touch the network. A mutation response is only reported as
// durable after flush() has committed the journal rows to Postgres, which is the
// same contract the app already honoured for Firebase.

const crypto = require('node:crypto');
const { applyChange } = require('./sada-db-project');

const JOURNAL_ROOT = 'system/pgJournal';
const META_ROOT = 'system/pgStore';

function nowIso() {
  return new Date().toISOString();
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function createPostgresStore(options = {}) {
  const pool = options.pool;
  if (!pool) throw new Error('createPostgresStore requires a pool.');
  const logger = options.logger || console;
  const db = options.db || null;
  const scheduleMs = Math.max(50, Math.min(5000, Number(options.scheduleMs) || 250));
  const flushTimeoutMs = Math.max(2000, Math.min(120000, Number(options.flushTimeoutMs) || 20000));

  let attachedDb = null;
  let originals = null;
  let closed = false;
  let timer = null;
  let inFlight = null;
  let hydrating = false;
  const state = {
    enabled: true,
    ready: false,
    mode: 'postgres-primary+sqlite-cache',
    pendingWrites: 0,
    flushedWrites: 0,
    failedWrites: 0,
    lastFlushAt: null,
    lastError: '',
    bootstrapped: null
  };

  function rawGet(path) {
    if (!attachedDb) return null;
    return originals.get.call(attachedDb, path);
  }
  function rawSet(path, value) {
    if (!attachedDb) return null;
    return originals.set.call(attachedDb, path, value);
  }
  function rawRemove(path) {
    if (!attachedDb) return null;
    return originals.remove.call(attachedDb, path);
  }

  function journalRow(op, path, value) {
    const id = Date.now().toString(36) + '_' + crypto.randomBytes(6).toString('hex');
    const row = { id, op, path: String(path || ''), value: value === undefined ? null : value, at: nowIso() };
    rawSet(JOURNAL_ROOT + '/' + id, row);
    state.pendingWrites = countPending();
    return id;
  }

  function countPending() {
    try {
      const root = rawGet(JOURNAL_ROOT);
      return isPlainObject(root) ? Object.keys(root).length : 0;
    } catch (_) {
      return state.pendingWrites;
    }
  }

  function scheduleFlush() {
    if (closed) return;
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flush().catch(() => {});
    }, scheduleMs);
    if (timer.unref) timer.unref();
  }

  function attach(targetDb = db) {
    if (!targetDb) throw new Error('Cannot attach Postgres store without the local database.');
    if (attachedDb && originals) {
      for (const [name, original] of Object.entries(originals)) attachedDb[name] = original;
    }
    attachedDb = targetDb;
    originals = {};
    for (const name of ['get', 'set', 'patch', 'remove', 'compareAndSet', 'importRoot']) {
      if (typeof targetDb[name] === 'function') originals[name] = targetDb[name];
    }
    targetDb.set = function (path, value) {
      const result = originals.set.call(targetDb, path, value);
      if (!hydrating) { journalRow('set', path, value); scheduleFlush(); }
      return result;
    };
    targetDb.patch = function (path, value) {
      const result = originals.patch.call(targetDb, path, value);
      if (!hydrating) { journalRow('patch', path, value); scheduleFlush(); }
      return result;
    };
    targetDb.remove = function (path) {
      const result = originals.remove.call(targetDb, path);
      if (!hydrating) { journalRow('remove', path, null); scheduleFlush(); }
      return result;
    };
    if (originals.compareAndSet) {
      targetDb.compareAndSet = function (path, expected, next) {
        const result = originals.compareAndSet.call(targetDb, path, expected, next);
        if (result && result.committed && !hydrating) { journalRow('set', path, next); scheduleFlush(); }
        return result;
      };
    }
    if (originals.importRoot) {
      targetDb.importRoot = function (root, importOptions) {
        const result = originals.importRoot.call(targetDb, root, importOptions);
        if (!hydrating) {
          for (const [key, value] of Object.entries(root || {})) journalRow('set', key, value);
          scheduleFlush();
        }
        return result;
      };
    }
    state.pendingWrites = countPending();
    return targetDb;
  }

  function reattach(targetDb) {
    if (attachedDb && originals) {
      for (const [name, original] of Object.entries(originals)) attachedDb[name] = original;
    }
    attachedDb = null;
    originals = null;
    return attach(targetDb);
  }

  async function flush(options2 = {}) {
    if (closed && !options2.allowClosed) return { ok: true, pending: state.pendingWrites, flushed: 0, closed: true };
    if (inFlight) return inFlight;
    const timeoutMs = Math.max(1000, Number(options2.timeoutMs) || flushTimeoutMs);
    inFlight = (async () => {
      let flushed = 0;
      const started = Date.now();
      try {
        for (;;) {
          const root = rawGet(JOURNAL_ROOT);
          const rows = isPlainObject(root)
            ? Object.values(root).filter(row => isPlainObject(row) && row.id && row.path).sort((a, b) => String(a.at).localeCompare(String(b.at)))
            : [];
          if (!rows.length) break;
          if (Date.now() - started > timeoutMs) break;
          // One transaction per journal batch keeps a mutation atomic while still
          // amortising round trips.
          const batch = rows.slice(0, 200);
          await pool.tx(async client => {
            for (const row of batch) {
              await applyChange(client, { op: row.op, path: row.path, value: row.value });
            }
          });
          for (const row of batch) rawRemove(JOURNAL_ROOT + '/' + row.id);
          flushed += batch.length;
          state.flushedWrites += batch.length;
        }
        state.lastFlushAt = nowIso();
        state.lastError = '';
        state.pendingWrites = countPending();
        return { ok: state.pendingWrites === 0, pending: state.pendingWrites, flushed };
      } catch (error) {
        state.lastError = String(error && error.message || error).slice(0, 300);
        state.failedWrites += 1;
        state.pendingWrites = countPending();
        logger.error('[PG_FLUSH_FAILED]', state.lastError);
        return { ok: false, pending: state.pendingWrites, flushed, error: state.lastError };
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  }

  // -------------------------------------------------------------------------
  // hydration: Postgres -> local cache
  // -------------------------------------------------------------------------
  const COLLECTION_HYDRATION = [
    { path: 'users', table: 'users', key: 'username', shape: 'object' },
    { path: 'orders', table: 'orders', key: 'id', shape: 'object' },
    { path: 'payments', table: 'payments', key: 'id', shape: 'object' },
    { path: 'refunds', table: 'refunds', key: 'id', shape: 'object' },
    { path: 'balanceLedger', table: 'wallet_ledger', key: 'id', shape: 'object' },
    { path: 'categoryMeta', table: 'catalog_categories', key: 'key', shape: 'object' },
    { path: 'apiKeys', table: 'api_keys', key: 'id', shape: 'object' },
    { path: 'notifications', table: 'notifications', key: 'id', shape: 'object' },
    { path: 'services', table: 'catalog_services', key: 'id', shape: 'object', where: "source = 'services'" },
    { path: 'adminFreeServices', table: 'catalog_services', key: 'id', shape: 'object', where: "source = 'free'" },
    { path: 'manualServices', table: 'catalog_services', key: 'id', shape: 'object', where: "source = 'manual'" },
    { path: 'providerServices', table: 'catalog_services', key: 'id', shape: 'object', where: "source = 'provider'" }
  ];

  async function hydrate(targetDb = attachedDb) {
    if (!targetDb) throw new Error('hydrate requires an attached database.');
    hydrating = true;
    const summary = {};
    try {
      for (const spec of COLLECTION_HYDRATION) {
        const where = spec.where ? ` WHERE ${spec.where}` : '';
        const rows = await pool.many(`SELECT ${spec.key} AS k, extra AS v FROM ${spec.table}${where}`);
        const out = {};
        for (const row of rows) {
          if (!row.k) continue;
          out[String(row.k)] = isPlainObject(row.v) ? row.v : {};
        }
        summary[spec.path] = rows.length;
        // PostgreSQL is authoritative once populated. Always replace the local
        // cache root, including with an empty object, so deleted/hidden rows do
        // not survive as stale services after a redeploy or cache rebuild.
        originals.set.call(targetDb, spec.path, out);
      }
      // support chats: rebuild chats/<user>/<message>
      const messages = await pool.many('SELECT chat_id, id, extra FROM support_messages ORDER BY created_at');
      {
        const chats = {};
        for (const row of messages) {
          const chat = chats[row.chat_id] || (chats[row.chat_id] = {});
          chat[row.id] = isPlainObject(row.extra) ? row.extra : {};
        }
        summary.chats = messages.length;
        // Clear stale locally cached chats when the durable table is empty.
        originals.set.call(targetDb, 'chats', chats);
      }
      // documents: single values and nested roots
      const docs = await pool.many("SELECT path, value FROM documents WHERE path NOT LIKE 'system/%'");
      const roots = {};
      for (const row of docs) {
        const parts = String(row.path).split('/');
        if (parts.length === 1) {
          originals.set.call(targetDb, parts[0], row.value);
        } else {
          const root = parts[0];
          roots[root] = roots[root] || {};
          roots[root][parts.slice(1).join('/')] = row.value;
        }
      }
      for (const [root, value] of Object.entries(roots)) originals.set.call(targetDb, root, value);
      summary.documents = docs.length;
      state.ready = true;
      return summary;
    } finally {
      hydrating = false;
    }
  }

  async function isEmpty() {
    const row = await pool.one(`SELECT
      (SELECT count(*) FROM users) AS users,
      (SELECT count(*) FROM orders) AS orders,
      (SELECT count(*) FROM catalog_services) AS services,
      (SELECT count(*) FROM documents) AS documents`);
    return !row || (Number(row.users) + Number(row.orders) + Number(row.services) + Number(row.documents)) === 0;
  }

  async function pushLocalToPostgres(targetDb, rootPaths) {
    const paths = Array.isArray(rootPaths) && rootPaths.length
      ? rootPaths
      : Object.keys(isPlainObject(originals.get.call(targetDb, '')) ? originals.get.call(targetDb, '') : {});
    let applied = 0;
    for (const path of paths) {
      const value = originals.get.call(targetDb, path);
      if (value === null || value === undefined) continue;
      await pool.tx(async client => {
        await applyChange(client, { op: 'set', path, value });
      });
      applied++;
    }
    return { roots: applied };
  }

  /**
   * Boot sequence:
   *  - Postgres has data  -> rebuild the local cache from Postgres.
   *  - Postgres is empty  -> push the local cache into Postgres once (first boot
   *                          after a restore of an existing SQLite backup).
   */
  async function bootstrap(options3 = {}) {
    const started = Date.now();
    const empty = await isEmpty();
    let result;
    if (empty) {
      const pushed = await pushLocalToPostgres(attachedDb, options3.rootPaths);
      result = { direction: 'local-to-postgres', ...pushed };
    } else {
      const hydrated = await hydrate(attachedDb);
      result = { direction: 'postgres-to-local', hydrated };
    }
    state.ready = true;
    state.bootstrapped = { ...result, at: nowIso(), ms: Date.now() - started };
    logger.info('[PG_STORE_BOOTSTRAP]', JSON.stringify(state.bootstrapped).slice(0, 400));
    return state.bootstrapped;
  }

  async function verify(options4 = {}) {
    const id = 'probe_' + Date.now().toString(36) + '_' + crypto.randomBytes(4).toString('hex');
    const path = 'system/healthChecks/' + id;
    const payload = { id, at: nowIso(), purpose: 'sada-postgres-connectivity' };
    let writeOk = false, readOk = false, deleteOk = false;
    try {
      await pool.query('INSERT INTO documents (path, value) VALUES ($1, $2::jsonb)', [path, JSON.stringify(payload)]);
      writeOk = true;
      const row = await pool.one('SELECT value FROM documents WHERE path = $1', [path]);
      readOk = !!row && row.value && row.value.id === id;
      await pool.query('DELETE FROM documents WHERE path = $1', [path]);
      const after = await pool.one('SELECT 1 FROM documents WHERE path = $1', [path]);
      deleteOk = !after;
      return { ok: writeOk && readOk && deleteOk, writeOk, readOk, deleteOk, latencyMs: 0 };
    } catch (error) {
      return { ok: false, writeOk, readOk, deleteOk, error: String(error && error.message || error).slice(0, 200) };
    }
  }

  function status() {
    return {
      enabled: true,
      ready: state.ready,
      mode: state.mode,
      pendingWrites: countPending(),
      flushedWrites: state.flushedWrites,
      failedWrites: state.failedWrites,
      lastFlushAt: state.lastFlushAt,
      lastError: state.lastError,
      pool: typeof pool.stats === 'function' ? pool.stats() : null,
      bootstrapped: state.bootstrapped
    };
  }

  async function shutdown() {
    closed = true;
    if (timer) { clearTimeout(timer); timer = null; }
    let result = { ok: true, pending: state.pendingWrites, flushed: 0 };
    try { result = await flush({ allowClosed: true, timeoutMs: 20000 }); } catch (_) {}
    try { await pool.close(); } catch (_) {}
    return result;
  }

  return { attach, reattach, bootstrap, hydrate, flush, status, verify, shutdown, isEmpty, pushLocalToPostgres, JOURNAL_ROOT, state };
}

module.exports = { createPostgresStore, JOURNAL_ROOT, META_ROOT };
