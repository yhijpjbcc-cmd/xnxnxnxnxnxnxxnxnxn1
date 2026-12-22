'use strict';

// PostgreSQL connection pool for Sada Iraq R29.
//
// One pool per process. Requests borrow a client only for the duration of a
// query (and only inside tx() for multi-statement work); nothing opens a
// connection per request. Reads that the request path needs stay in the local
// in-process cache, so the pool is sized for the write path plus admin queries,
// not for visitor traffic.

// `pg` is required lazily so a deployment without DATABASE_URL still boots even if
// the dependency is missing from an older node_modules.
let PoolCtor = null;
function PoolClass() {
  if (!PoolCtor) {
    try { PoolCtor = require('pg').Pool; }
    catch (error) { throw new Error('حزمة pg غير مثبتة؛ شغّل npm install قبل استخدام PostgreSQL.'); }
  }
  return PoolCtor;
}

const DEFAULT_MAX = 12;
const DEFAULT_STATEMENT_TIMEOUT_MS = 15000;
const DEFAULT_IDLE_TX_TIMEOUT_MS = 20000;
const DEFAULT_CONNECT_TIMEOUT_MS = 5000;

function readInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function connectionString() {
  return String(process.env.DATABASE_URL || process.env.SADA_DATABASE_URL || '').trim();
}

function isConfigured() {
  return !!connectionString();
}

function sslOption(url) {
  const mode = String(process.env.SADA_PG_SSL || '').trim().toLowerCase();
  if (mode === 'disable' || mode === 'off' || mode === 'false') return false;
  if (mode === 'require' || mode === 'true') return { rejectUnauthorized: false };
  // Railway and most managed providers terminate TLS; local sockets do not.
  const host = (() => { try { return new URL(url).hostname; } catch { return ''; } })();
  if (['localhost', '127.0.0.1', '::1', ''].includes(host)) return false;
  return { rejectUnauthorized: false };
}

function createPool(options = {}) {
  const url = options.connectionString || connectionString();
  if (!url) throw new Error('DATABASE_URL (or SADA_DATABASE_URL) is not set.');
  const max = readInt(options.max || process.env.SADA_PG_POOL_MAX, DEFAULT_MAX, 1, 50);
  const statementTimeout = readInt(
    options.statementTimeoutMs || process.env.SADA_PG_STATEMENT_TIMEOUT_MS,
    DEFAULT_STATEMENT_TIMEOUT_MS, 1000, 120000
  );
  const idleTxTimeout = readInt(
    options.idleTxTimeoutMs || process.env.SADA_PG_IDLE_TX_TIMEOUT_MS,
    DEFAULT_IDLE_TX_TIMEOUT_MS, 1000, 120000
  );
  const Pool = PoolClass();
  const pool = new Pool({
    connectionString: url,
    max,
    min: readInt(process.env.SADA_PG_POOL_MIN, 0, 0, 10),
    idleTimeoutMillis: readInt(process.env.SADA_PG_IDLE_TIMEOUT_MS, 30000, 1000, 300000),
    connectionTimeoutMillis: readInt(process.env.SADA_PG_CONNECT_TIMEOUT_MS, DEFAULT_CONNECT_TIMEOUT_MS, 500, 60000),
    application_name: String(options.applicationName || 'sadairaq-r29'),
    ssl: options.ssl !== undefined ? options.ssl : sslOption(url),
    // Session-level guard rails: a runaway query cannot pin a connection forever.
    options: `-c statement_timeout=${statementTimeout} -c idle_in_transaction_session_timeout=${idleTxTimeout}`
  });
  pool.on('error', error => {
    console.error('[PG_POOL_ERROR]', String(error && error.message || error).slice(0, 200));
  });

  const stats = () => ({
    configured: true,
    max,
    total: pool.totalCount,
    idle: pool.idleCount,
    waiting: pool.waitingCount,
    statementTimeoutMs: statementTimeout
  });

  async function query(text, params) {
    return pool.query(text, params);
  }
  async function one(text, params) {
    const result = await pool.query(text, params);
    return result.rows[0] || null;
  }
  async function many(text, params) {
    const result = await pool.query(text, params);
    return result.rows;
  }
  async function tx(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch (_) { /* connection already broken */ }
      throw error;
    } finally {
      client.release();
    }
  }
  async function ping() {
    const started = Date.now();
    const row = await one('SELECT 1 AS ok, current_database() AS db, version() AS version');
    return { ok: !!row && row.ok === 1, database: row ? row.db : null, version: row ? String(row.version || '').split(' ').slice(0, 2).join(' ') : null, latencyMs: Date.now() - started };
  }
  async function close() {
    try { await pool.end(); } catch (_) { /* already closed */ }
  }

  return { pool, query, one, many, tx, ping, stats, close, max, statementTimeoutMs: statementTimeout };
}

module.exports = { createPool, isConfigured, connectionString, DEFAULT_MAX, DEFAULT_STATEMENT_TIMEOUT_MS };
