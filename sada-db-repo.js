'use strict';

// Indexed read/write helpers for the hot paths.
//
// These replace "load the whole table into JS and filter" with keyset-paginated,
// indexed queries and SQL aggregates. Everything here is optional at runtime:
// server.js falls back to its legacy path if Postgres is not configured or a
// query fails, so a database hiccup degrades rather than breaks the site.

const MAX_LIMIT = 500;

function clampLimit(value, fallback = 50) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(MAX_LIMIT, Math.trunc(n));
}

function createRepository(pool) {
  if (!pool) throw new Error('createRepository requires a pool.');

  // -------------------------------------------------------------------------
  // users
  // -------------------------------------------------------------------------
  async function listUsers(options = {}) {
    const limit = clampLimit(options.limit, 50);
    const params = [];
    const where = [];
    if (options.search) {
      params.push('%' + String(options.search).toLowerCase() + '%');
      where.push(`(lower(username) LIKE $${params.length} OR lower(coalesce(name,'')) LIKE $${params.length} OR lower(coalesce(email,'')) LIKE $${params.length})`);
    }
    if (options.role) { params.push(String(options.role)); where.push(`role = $${params.length}`); }
    if (options.banned === true) where.push('banned');
    if (options.cursor) { params.push(options.cursor); where.push(`created_at < $${params.length}::timestamptz`); }
    params.push(limit);
    const rows = await pool.many(
      `SELECT username, name, email, role, balance_units, level, banned, joined_at, created_at, total_orders, total_spent
         FROM users
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC NULLS LAST, username ASC
        LIMIT $${params.length}`,
      params
    );
    return {
      users: rows,
      nextCursor: rows.length === limit ? rows[rows.length - 1].created_at : null,
      complete: rows.length < limit
    };
  }

  async function getUser(username) {
    return pool.one('SELECT * FROM users WHERE username = $1', [String(username)]);
  }

  async function countUsers() {
    const row = await pool.one('SELECT count(*)::int AS total, count(*) FILTER (WHERE banned)::int AS banned FROM users');
    return row || { total: 0, banned: 0 };
  }

  // -------------------------------------------------------------------------
  // orders
  // -------------------------------------------------------------------------
  async function listOrders(options = {}) {
    const limit = clampLimit(options.limit, 100);
    const params = [];
    const where = [];
    if (options.username) { params.push(String(options.username)); where.push(`username = $${params.length}`); }
    if (options.status) { params.push(String(options.status)); where.push(`status = $${params.length}`); }
    if (options.from) { params.push(String(options.from)); where.push(`created_at >= $${params.length}::timestamptz`); }
    if (options.to) { params.push(String(options.to)); where.push(`created_at <= $${params.length}::timestamptz`); }
    if (options.search) {
      params.push('%' + String(options.search).toLowerCase() + '%');
      where.push(`(lower(id) LIKE $${params.length} OR lower(coalesce(site_order_id,'')) LIKE $${params.length} OR lower(username) LIKE $${params.length})`);
    }
    if (options.cursorCreatedAt && options.cursorId) {
      params.push(String(options.cursorCreatedAt), String(options.cursorId));
      where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`);
    }
    params.push(limit);
    const rows = await pool.many(
      `SELECT id, site_order_id, username, service_id, service_name, quantity, link, status,
              charge_units, charge_iqd, charge_usd, provider_id, provider_order_id, created_at, updated_at, extra
         FROM orders
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC NULLS LAST, id DESC
        LIMIT $${params.length}`,
      params
    );
    const last = rows[rows.length - 1];
    return {
      orders: rows,
      nextCursor: rows.length === limit && last ? { createdAt: last.created_at, id: last.id } : null,
      complete: rows.length < limit
    };
  }

  // Raw rows (the original record in `extra`) for a bounded time window. Used by
  // the admin stats path so it reads an indexed range instead of the whole table.
  async function rawOrders(options = {}) {
    const limit = Math.min(Number(options.limit) || 20000, 100000);
    const params = [];
    const where = [];
    if (options.from) { params.push(String(options.from)); where.push(`created_at >= $${params.length}::timestamptz`); }
    if (options.to) { params.push(String(options.to)); where.push(`created_at <= $${params.length}::timestamptz`); }
    params.push(limit);
    const rows = await pool.many(
      `SELECT extra FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC NULLS LAST LIMIT $${params.length}`,
      params
    );
    return rows.map(row => row.extra).filter(Boolean);
  }

  async function countOrders(options = {}) {
    const params = [];
    const where = [];
    if (options.from) { params.push(String(options.from)); where.push(`created_at >= $${params.length}::timestamptz`); }
    if (options.to) { params.push(String(options.to)); where.push(`created_at <= $${params.length}::timestamptz`); }
    const row = await pool.one(`SELECT count(*)::int AS n FROM orders ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, params);
    return row ? Number(row.n) : 0;
  }

  async function rawLedger(options = {}) {
    const limit = Math.min(Number(options.limit) || 20000, 100000);
    const params = [];
    const where = [];
    if (options.from) { params.push(String(options.from)); where.push(`created_at >= $${params.length}::timestamptz`); }
    if (options.to) { params.push(String(options.to)); where.push(`created_at <= $${params.length}::timestamptz`); }
    params.push(limit);
    const rows = await pool.many(
      `SELECT extra FROM wallet_ledger ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC NULLS LAST LIMIT $${params.length}`,
      params
    );
    return rows.map(row => row.extra).filter(Boolean);
  }

  async function userOrders(username, options = {}) {
    return listOrders({ username, limit: options.limit || 100, status: options.status });
  }

  async function orderCounts(options = {}) {
    const params = [];
    let range = '';
    if (options.from) { params.push(String(options.from)); range += ` AND created_at >= $${params.length}::timestamptz`; }
    if (options.to) { params.push(String(options.to)); range += ` AND created_at <= $${params.length}::timestamptz`; }
    const row = await pool.one(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE status = 'pending')::int AS pending,
              count(*) FILTER (WHERE status = 'processing')::int AS processing,
              count(*) FILTER (WHERE status = 'completed')::int AS completed,
              count(*) FILTER (WHERE status = 'cancelled')::int AS cancelled,
              count(*) FILTER (WHERE status = 'failed')::int AS failed,
              count(*) FILTER (WHERE status = 'refunded')::int AS refunded,
              coalesce(sum(charge_usd), 0)::numeric(18,4) AS sales_usd,
              coalesce(sum(charge_iqd), 0)::numeric(18,4) AS sales_iqd,
              coalesce(sum(provider_cost_usd), 0)::numeric(18,4) AS cost_usd
         FROM orders WHERE 1 = 1${range}`,
      params
    );
    return row || {};
  }

  async function overdueOrders(hours) {
    const rows = await pool.many(
      `SELECT id, username, status, created_at FROM orders
        WHERE status IN ('pending','processing')
          AND created_at < now() - ($1::int * interval '1 hour')
        ORDER BY created_at ASC LIMIT 200`,
      [Number(hours) || 3]
    );
    return rows;
  }

  // -------------------------------------------------------------------------
  // payments / refunds
  // -------------------------------------------------------------------------
  async function listPayments(options = {}) {
    const limit = clampLimit(options.limit, 100);
    const params = [];
    const where = [];
    if (options.status) { params.push(String(options.status)); where.push(`status = $${params.length}`); }
    if (options.username) { params.push(String(options.username)); where.push(`username = $${params.length}`); }
    params.push(limit);
    const rows = await pool.many(
      `SELECT id, username, amount_iqd, amount_usd, method, status, created_at, decided_at, decided_by, extra
         FROM payments ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC NULLS LAST, id DESC LIMIT $${params.length}`,
      params
    );
    return { payments: rows, complete: rows.length < limit };
  }

  async function pendingPaymentsCount() {
    const row = await pool.one("SELECT count(*)::int AS pending FROM payments WHERE status = 'pending'");
    return row ? row.pending : 0;
  }

  async function listRefunds(options = {}) {
    const limit = clampLimit(options.limit, 100);
    const params = [];
    const where = [];
    if (options.status) { params.push(String(options.status)); where.push(`status = $${params.length}`); }
    if (options.username) { params.push(String(options.username)); where.push(`username = $${params.length}`); }
    params.push(limit);
    const rows = await pool.many(
      `SELECT id, order_id, username, amount_units, amount_iqd, reason, status, created_at, extra
         FROM refunds ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC NULLS LAST, id DESC LIMIT $${params.length}`,
      params
    );
    const totals = await pool.one(
      `SELECT count(*)::int AS count, coalesce(sum(amount_iqd),0)::numeric(18,4) AS iqd, coalesce(sum(amount_units),0)::numeric(18,4) AS units
         FROM refunds ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`,
      params.slice(0, params.length - 1)
    );
    return { refunds: rows, totals: totals || { count: 0, iqd: 0, units: 0 }, complete: rows.length < limit };
  }

  // -------------------------------------------------------------------------
  // wallet ledger
  // -------------------------------------------------------------------------
  async function ledgerForUser(username, options = {}) {
    const limit = clampLimit(options.limit, 100);
    const rows = await pool.many(
      `SELECT id, username, delta_units, balance_after, kind, reason, source, order_id, created_at
         FROM wallet_ledger WHERE username = $1 ORDER BY created_at DESC LIMIT $2`,
      [String(username), limit]
    );
    return rows;
  }

  async function ledgerTotals(from, to) {
    const params = [];
    let range = '';
    if (from) { params.push(String(from)); range += ` AND created_at >= $${params.length}::timestamptz`; }
    if (to) { params.push(String(to)); range += ` AND created_at <= $${params.length}::timestamptz`; }
    return pool.one(
      `SELECT kind, count(*)::int AS entries, coalesce(sum(delta_units),0)::numeric(18,4) AS total
         FROM wallet_ledger WHERE 1 = 1${range} GROUP BY kind ORDER BY entries DESC`,
      params
    );
  }

  // -------------------------------------------------------------------------
  // catalog
  // -------------------------------------------------------------------------
  async function listServices(options = {}) {
    const limit = clampLimit(options.limit, 200);
    const params = [];
    const where = [];
    if (options.categoryKey) { params.push(String(options.categoryKey)); where.push(`category_key = $${params.length}`); }
    if (options.categoryName) { params.push(String(options.categoryName)); where.push(`category_name = $${params.length}`); }
    if (options.platform) { params.push(String(options.platform)); where.push(`platform = $${params.length}`); }
    if (options.active === true) where.push('active');
    if (options.publicOnly === true) where.push('public_visible');
    params.push(limit);
    const rows = await pool.many(
      `SELECT id, source, name, category_key, category_name, platform, rate_per_1000, min_qty, max_qty, active, public_visible
         FROM catalog_services ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY sort_index NULLS LAST, id LIMIT $${params.length}`,
      params
    );
    return { services: rows, complete: rows.length < limit };
  }

  async function listCategories(options = {}) {
    const params = [];
    const where = [];
    if (options.platformScope) { params.push(String(options.platformScope)); where.push(`platform_scope = $${params.length}`); }
    const rows = await pool.many(
      `SELECT key, name, platform, platform_scope, platforms, global_section, pinned, sort_index
         FROM catalog_categories ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY sort_index NULLS LAST, name`,
      params
    );
    return rows;
  }

  async function catalogCounts() {
    return pool.one(`SELECT
      (SELECT count(*)::int FROM catalog_services) AS services,
      (SELECT count(*)::int FROM catalog_services WHERE public_visible AND active) AS public_services,
      (SELECT count(*)::int FROM catalog_categories) AS categories`);
  }

  // -------------------------------------------------------------------------
  // api keys
  // -------------------------------------------------------------------------
  async function listApiKeys(options = {}) {
    const limit = clampLimit(options.limit, 100);
    const params = [];
    const where = [];
    if (options.status) { params.push(String(options.status)); where.push(`status = $${params.length}`); }
    params.push(limit);
    const rows = await pool.many(
      `SELECT id, username, key_prefix, masked, status, activation_state, created_at, expires_at, revoked_at, last_used_at
         FROM api_keys ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
    const summary = await pool.one(`SELECT count(*)::int AS total,
        count(*) FILTER (WHERE status = 'active')::int AS active,
        count(*) FILTER (WHERE status = 'pending')::int AS pending,
        count(*) FILTER (WHERE status = 'blocked')::int AS blocked,
        count(*) FILTER (WHERE status = 'revoked')::int AS revoked,
        count(DISTINCT username)::int AS users FROM api_keys`);
    return { keys: rows, summary: summary || { total: 0, active: 0, pending: 0, blocked: 0, revoked: 0, users: 0 } };
  }

  async function findApiKeyByHash(hash) {
    return pool.one('SELECT * FROM api_keys WHERE key_hash = $1', [String(hash)]);
  }

  // -------------------------------------------------------------------------
  // notifications / support
  // -------------------------------------------------------------------------
  async function listNotifications(username, options = {}) {
    const limit = clampLimit(options.limit, 50);
    return pool.many(
      `SELECT id, username, type, title, body, meta, read_at, created_at FROM notifications
        WHERE username = $1 OR username IS NULL ORDER BY created_at DESC LIMIT $2`,
      [String(username), limit]
    );
  }

  async function markNotificationsSeen(username, ids) {
    if (!Array.isArray(ids) || !ids.length) return 0;
    const result = await pool.query(
      `UPDATE notifications SET read_at = now() WHERE username = $1 AND id = ANY($2::text[]) AND read_at IS NULL`,
      [String(username), ids]
    );
    return result.rowCount || 0;
  }

  async function listSupportChats(options = {}) {
    const limit = clampLimit(options.limit, 100);
    return pool.many(
      `SELECT c.id, c.username, c.status, c.last_message_at, c.unread_admin,
              (SELECT body FROM support_messages m WHERE m.chat_id = c.id ORDER BY created_at DESC LIMIT 1) AS last_message
         FROM support_chats c
        ORDER BY c.last_message_at DESC NULLS LAST LIMIT $1`,
      [limit]
    );
  }

  async function listSupportMessages(chatId, options = {}) {
    const limit = clampLimit(options.limit, 100);
    return pool.many(
      `SELECT id, chat_id, username, sender_role, body, created_at, read_by_admin, read_by_user
         FROM support_messages WHERE chat_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [String(chatId), limit]
    );
  }

  // -------------------------------------------------------------------------
  // dashboard / stats (single round trip, index-only where possible)
  // -------------------------------------------------------------------------
  async function dashboard() {
    return pool.one(`SELECT
      (SELECT count(*)::int FROM users) AS users,
      (SELECT count(*)::int FROM users WHERE coalesce(role,'user') <> 'admin') AS users_non_admin,
      (SELECT count(*)::int FROM orders) AS orders,
      (SELECT count(*)::int FROM orders WHERE status IN ('pending','processing')) AS pending_orders,
      (SELECT count(*)::int FROM payments WHERE status = 'pending') AS pending_payments,
      (SELECT coalesce(sum(charge_iqd),0)::numeric(18,4) FROM orders WHERE status = 'completed') AS revenue_iqd,
      (SELECT count(*)::int FROM catalog_services) AS services,
      (SELECT count(*)::int FROM catalog_categories) AS categories`);
  }

  async function salesSummary(from, to) {
    const params = [];
    let range = '';
    if (from) { params.push(String(from)); range += ` AND created_at >= $${params.length}::timestamptz`; }
    if (to) { params.push(String(to)); range += ` AND created_at <= $${params.length}::timestamptz`; }
    return pool.one(
      `SELECT
         count(*)::int AS orders,
         count(*) FILTER (WHERE created_at >= date_trunc('day', now()))::int AS today,
         count(*) FILTER (WHERE created_at >= now() - interval '7 days')::int AS week,
         count(*) FILTER (WHERE created_at >= now() - interval '30 days')::int AS month,
         coalesce(sum(charge_usd),0)::numeric(18,4) AS sales_usd,
         coalesce(sum(provider_cost_usd),0)::numeric(18,4) AS cost_usd
       FROM orders WHERE 1 = 1${range}`,
      params
    );
  }

  // -------------------------------------------------------------------------
  // settings / audit
  // -------------------------------------------------------------------------
  async function getSetting(key) {
    const row = await pool.one('SELECT value FROM settings WHERE key = $1', [String(key)]);
    return row ? row.value : null;
  }

  async function setSetting(key, value) {
    await pool.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [String(key), JSON.stringify(value === undefined ? null : value)]
    );
    return true;
  }

  async function audit(entry = {}) {
    await pool.query(
      `INSERT INTO audit_logs (actor, actor_role, action, target, ip, user_agent, before, after)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8::jsonb)`,
      [
        entry.actor || null, entry.actorRole || null, String(entry.action || 'unknown').slice(0, 120),
        entry.target ? String(entry.target).slice(0, 200) : null, entry.ip || null,
        entry.userAgent ? String(entry.userAgent).slice(0, 300) : null,
        entry.before === undefined ? null : JSON.stringify(entry.before),
        entry.after === undefined ? null : JSON.stringify(entry.after)
      ]
    );
  }

  async function listAudit(options = {}) {
    const limit = clampLimit(options.limit, 100);
    const params = [];
    const where = [];
    if (options.actor) { params.push(String(options.actor)); where.push(`actor = $${params.length}`); }
    if (options.action) { params.push(String(options.action)); where.push(`action = $${params.length}`); }
    params.push(limit);
    return pool.many(
      `SELECT id, actor, actor_role, action, target, created_at FROM audit_logs
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC LIMIT $${params.length}`,
      params
    );
  }

  return {
    listUsers, getUser, countUsers,
    listOrders, userOrders, orderCounts, overdueOrders, rawOrders, countOrders, rawLedger,
    listPayments, pendingPaymentsCount, listRefunds,
    ledgerForUser, ledgerTotals,
    listServices, listCategories, catalogCounts,
    listApiKeys, findApiKeyByHash,
    listNotifications, markNotificationsSeen,
    listSupportChats, listSupportMessages,
    dashboard, salesSummary,
    getSetting, setSetting, audit, listAudit
  };
}

module.exports = { createRepository, clampLimit };
