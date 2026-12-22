'use strict';

// Projection layer: maps the application's legacy key/value roots onto the
// relational Postgres schema.
//
// The application keeps writing through its existing readJSON/writeJSON seam.
// That seam lands in the local SQLite tree; every write is then journaled and
// projected here, inside one transaction, into real tables with real columns.
//
// Two rules make this safe:
//   1. Promoted columns are for querying only; `extra` always stores the whole
//      original record, so hydration reproduces exactly what the app wrote.
//   2. An unknown path is never dropped: it goes to `documents`.

const crypto = require('node:crypto');

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);

// root path -> descriptor
//   kind: 'collection'  many rows, key = child key
//         'document'    one JSON value stored in settings/documents
//         'nested'      collection of collections (support chats)
const ROOTS = {
  users: { kind: 'collection', table: 'users', map: mapUser },
  orders: { kind: 'collection', table: 'orders', map: mapOrder },
  payments: { kind: 'collection', table: 'payments', map: mapPayment },
  refunds: { kind: 'collection', table: 'refunds', map: mapRefund },
  balanceLedger: { kind: 'collection', table: 'wallet_ledger', map: mapLedger },
  discountLedger: { kind: 'collection', table: 'wallet_ledger', map: row => mapLedger(row, 'discount') },
  earnRequests: { kind: 'collection', table: 'documents', map: null },
  services: { kind: 'collection', table: 'catalog_services', map: row => mapService(row, 'services') },
  adminFreeServices: { kind: 'collection', table: 'catalog_services', map: row => mapService(row, 'free') },
  manualServices: { kind: 'collection', table: 'catalog_services', map: row => mapService(row, 'manual') },
  providerServices: { kind: 'collection', table: 'catalog_services', map: row => mapService(row, 'provider') },
  categoryMeta: { kind: 'collection', table: 'catalog_categories', map: mapCategory },
  apiKeys: { kind: 'collection', table: 'api_keys', map: mapApiKey },
  apiServices: { kind: 'collection', table: 'documents', map: null },
  apiRefills: { kind: 'collection', table: 'documents', map: null },
  notifications: { kind: 'collection', table: 'notifications', map: mapNotification },
  userNotifications: { kind: 'collection', table: 'notifications', map: mapNotification },
  userNotificationSeen: { kind: 'document' },
  chats: { kind: 'nested', table: 'support_messages', map: mapSupportMessage },
  'providers/legacy': { kind: 'document' },
  'providers/runtime': { kind: 'document' },
  settings: { kind: 'document' },
  catalogSettings: { kind: 'document' },
  statsState: { kind: 'document' },
  orderAuditState: { kind: 'document' },
  catalogRecovery: { kind: 'collection', table: 'documents', map: null },
  'pricing/changes': { kind: 'collection', table: 'documents', map: null },
  googleAccounts: { kind: 'collection', table: 'documents', map: null },
  freeServiceUsage: { kind: 'collection', table: 'documents', map: null },
  pushTokens: { kind: 'collection', table: 'documents', map: null },
  pushNotifications: { kind: 'collection', table: 'documents', map: null },
  quarantinedProviderServices: { kind: 'collection', table: 'documents', map: null },
  databaseBackupStatus: { kind: 'document' },
  databaseRestoreStatus: { kind: 'document' },
  firebaseToSqliteImportReport: { kind: 'document' },
  publicSiteOrderStatsCache: { kind: 'document' },
  legacyImportStaging: { kind: 'document' },
  legacyImportState: { kind: 'document' },
  legacyImportUsersPrivate: { kind: 'collection', table: 'documents', map: null },
  legacyImportTransactionsPrivate: { kind: 'collection', table: 'documents', map: null },
  legacySeedBootstrapStatus: { kind: 'document' },
  translations: { kind: 'collection', table: 'documents', map: null },
  adminFreeServiceGroups: { kind: 'collection', table: 'documents', map: null },
  emailChallenges: { kind: 'collection', table: 'documents', map: null },
  providerFailures: { kind: 'collection', table: 'documents', map: null },
  'bots/telegram/orderState': { kind: 'document' },
  'bots/telegram/notifications': { kind: 'collection', table: 'documents', map: null }
};

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------
function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function str(value, max = 4000) {
  if (value === undefined || value === null) return null;
  const s = String(value).trim();
  if (!s) return null;
  return s.length > max ? s.slice(0, max) : s;
}
function num(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const cleaned = String(value).replace(/[,\s]/g, '').replace(/[^0-9.+-]/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}
function int(value) {
  const n = num(value);
  return n === null ? null : Math.trunc(n);
}
function bool(value, fallback = false) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  const s = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(s)) return true;
  if (['false', '0', 'no', 'off'].includes(s)) return false;
  return fallback;
}
function ts(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number' || /^\d+$/.test(String(value))) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    // seconds vs milliseconds
    const ms = n < 1e11 ? n * 1000 : n;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  }
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function first(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return null;
}
function hashOf(value) {
  return crypto.createHash('sha256').update(JSON.stringify(value === undefined ? null : value)).digest('hex');
}
function pathParts(pathname) {
  const raw = String(pathname || '').replace(/^\/+|\/+$/g, '');
  if (!raw) return [];
  const parts = raw.split('/');
  for (const part of parts) {
    if (!part || FORBIDDEN.has(part)) throw new Error('مسار غير صالح للمزامنة: ' + pathname);
  }
  return parts;
}

// ---------------------------------------------------------------------------
// row mappers: legacy record -> column values
// ---------------------------------------------------------------------------
function mapUser(row, key) {
  const record = isPlainObject(row) ? row : {};
  const username = str(first(record.username, record.user, record.userName, key), 150);
  return {
    username,
    name: str(first(record.name, record.fullName, record.displayName), 200),
    email: str(first(record.email, record.mail), 254),
    email_verified: bool(first(record.emailVerified, record.verified), false),
    password_hash: str(first(record.passwordHash, record.password, record.pass, record.passHash), 500),
    role: str(first(record.role), 30) || 'user',
    balance_units: num(first(record.balance, record.balanceUnits, record.walletBalance)) || 0,
    level: str(first(record.level), 60),
    phone: str(first(record.phone, record.phoneNumber), 40),
    telegram: str(first(record.telegram, record.telegramUsername), 120),
    banned: bool(first(record.banned, record.blocked), false),
    ban_reason: str(first(record.banReason, record.bannedReason), 500),
    total_spent: num(first(record.totalSpent, record.spent)) || 0,
    total_orders: int(first(record.totalOrders, record.ordersCount)) || 0,
    joined_at: ts(first(record.joined, record.joinedAt, record.createdAt)),
    last_login_at: ts(first(record.lastLoginAt, record.lastLogin)),
    created_at: ts(first(record.createdAt, record.joined, record.joinedAt)),
    updated_at: ts(first(record.updatedAt)) || new Date().toISOString(),
    extra: record
  };
}

function mapOrder(row, key) {
  const record = isPlainObject(row) ? row : {};
  const id = str(first(record.id, record.siteOrderId, record.localId, record.orderId, record.order_id, key), 200);
  return {
    id,
    site_order_id: str(first(record.siteOrderId, record.publicOrderNo, record.publicOrderNumber), 200),
    username: str(first(record.user, record.username, record.userName, record.customerUsername, record.customer_username), 150) || '',
    service_id: str(first(record.serviceId, record.service_id, record.siteServiceId), 200),
    service_name: str(first(record.serviceName, record.service), 300),
    category: str(first(record.category, record.categoryName, record.section), 300),
    quantity: int(first(record.quantity, record.qty)),
    link: str(first(record.link, record.url, record.target), 2000),
    status: str(first(record.status), 40) || 'pending',
    charge_units: num(first(record.chargeUnits, record.total, record.chargeIQD, record.chargeIqd)) || 0,
    charge_iqd: num(first(record.chargeIQD, record.chargeIqd, record.totalIQD)),
    charge_usd: num(first(record.chargeUsd, record.totalUsd, record.amountUsd, record.priceUsd)),
    provider_id: str(first(record.providerId, record.provider_id), 200),
    provider_order_id: str(first(record.providerOrderId, record.provider_order_id, record.smmpartyOrderId), 200),
    provider_cost_usd: num(first(record.providerCostUsd, record.smmCostUsd, record.providerCost)),
    refund_units: num(first(record.refundAmountUsd, record.totalRefundUsd, record.refundAmountIQD)) || 0,
    created_at: ts(first(record.createdAt, record.created_at, record.createdMs, record.timestamp)),
    updated_at: ts(first(record.updatedAt, record.updated_at, record.statusUpdatedAt)),
    extra: record
  };
}

function mapPayment(row, key) {
  const record = isPlainObject(row) ? row : {};
  return {
    id: str(first(record.id, record.transactionId, record.reference, key), 200),
    username: str(first(record.user, record.username), 150),
    amount_iqd: num(first(record.amountIQD, record.amountIqd, record.amount)),
    amount_usd: num(first(record.amountUsd, record.usd)),
    method: str(first(record.method, record.provider, record.type), 60),
    status: str(first(record.status), 40) || 'pending',
    sender_name: str(first(record.senderName, record.sender), 200),
    sender_phone: str(first(record.senderPhone, record.phone, record.fromPhone), 40),
    reference: str(first(record.reference, record.txnRef, record.receiptNumber), 200),
    note: str(first(record.note, record.notes, record.adminNote), 1000),
    created_at: ts(first(record.createdAt, record.created_at, record.timestamp)),
    decided_at: ts(first(record.decidedAt, record.approvedAt, record.reviewedAt)),
    decided_by: str(first(record.decidedBy, record.reviewedBy), 150),
    extra: record
  };
}

function mapRefund(row, key) {
  const record = isPlainObject(row) ? row : {};
  return {
    id: str(first(record.id, record.refundId, key), 200),
    order_id: str(first(record.orderId, record.order_id, record.siteOrderId), 200),
    username: str(first(record.user, record.username), 150),
    amount_units: num(first(record.amountUsd, record.amount, record.amountIQD)) || 0,
    amount_iqd: num(first(record.amountIQD, record.amountIqd)),
    reason: str(first(record.reason, record.note), 1000),
    status: str(first(record.status), 40) || 'pending',
    created_at: ts(first(record.createdAt, record.created_at, record.timestamp)),
    decided_at: ts(first(record.decidedAt, record.reviewedAt)),
    decided_by: str(first(record.decidedBy, record.reviewedBy), 150),
    extra: record
  };
}

function mapLedger(row, kindFallback) {
  const record = isPlainObject(row) ? row : {};
  return {
    id: str(first(record.id, record.ledgerId, record.ref, key), 200),
    username: str(first(record.user, record.username), 150) || '',
    delta_units: num(first(record.delta, record.amountUSD, record.amountUsd, record.amount, record.change)) || 0,
    balance_after: num(first(record.balanceAfter, record.balance, record.after)),
    kind: str(first(record.kind, record.type, kindFallback), 60) || (kindFallback || 'adjustment'),
    reason: str(first(record.reason, record.note, record.description), 1000),
    source: str(first(record.source, record.method), 100),
    order_id: str(first(record.orderId, record.order_id), 200),
    payment_id: str(first(record.paymentId, record.transactionId), 200),
    actor: str(first(record.by, record.actor, record.admin), 150),
    created_at: ts(first(record.createdAt, record.created_at, record.timestamp)),
    extra: record
  };
}

function mapService(row, source) {
  const record = isPlainObject(row) ? row : {};
  const groups = Array.isArray(record.categories) ? record.categories
    : Array.isArray(record.groups) ? record.groups
    : record.category ? [record.category] : [];
  const disabled = record.active === false || record.enabled === false || record.disabled === true;
  return {
    id: str(first(record.id, record.serviceId, record.siteServiceId, record.key), 200),
    source: source || 'services',
    provider_id: str(first(record.providerId, record.provider_id, record.provider), 200),
    provider_service_id: str(first(record.providerServiceId, record.provider_service_id, record.smmServiceId), 200),
    name: str(first(record.name, record.title, record.serviceName), 400) || '',
    category_key: str(first(record.categoryKey, record.category_key), 200),
    category_name: str(first(...groups), 300),
    platform: str(first(record.platform, record.network), 60),
    rate_per_1000: num(first(record.rate, record.pricePer1000, record.ratePer1000, record.sellRate)),
    price_units: num(first(record.price, record.priceUsd, record.chargeUsd)),
    min_qty: int(first(record.min, record.minQty, record.minimum)),
    max_qty: int(first(record.max, record.maxQty, record.maximum)),
    active: !disabled,
    public_visible: record.publicVisible === false || record.hidden === true ? false : !disabled,
    description: str(first(record.description, record.desc), 4000),
    sort_index: int(first(record.sortIndex, record.order, record.position)),
    created_at: ts(first(record.createdAt)),
    updated_at: ts(first(record.updatedAt)) || new Date().toISOString(),
    extra: record
  };
}

function mapCategory(row, key) {
  const record = isPlainObject(row) ? row : {};
  const platforms = Array.isArray(record.platforms) ? record.platforms.map(p => String(p)) : [];
  return {
    key: str(first(record.key, key), 200),
    name: str(first(record.name, record.title, key), 300) || '',
    platform: str(first(record.platform), 60),
    platform_scope: str(first(record.platformScope, record.platform), 60),
    platforms,
    global_section: bool(first(record.globalCatalogSection, record.isGlobalCatalogSection), false),
    pinned: bool(first(record.pinned), false),
    pin_scope: str(first(record.pinScope), 30),
    pinned_platform: str(first(record.pinnedPlatform), 60),
    image: str(first(record.image), 2000),
    image_preset: str(first(record.imagePreset55, record.imagePreset), 60),
    keep_empty: bool(first(record.keepEmptySection, record.emptySectionExplicitConsent), false),
    sort_index: int(first(record.sortIndex, record.order, record.position)),
    created_at: ts(first(record.createdAt)),
    updated_at: ts(first(record.updatedAt)) || new Date().toISOString(),
    extra: record
  };
}

function mapApiKey(row, key) {
  const record = isPlainObject(row) ? row : {};
  const plaintext = str(first(record.apiKey, record.key, record.token), 400);
  return {
    id: str(first(record.id, record.keyId, key), 200),
    username: str(first(record.user, record.username), 150) || '',
    key_hash: plaintext ? crypto.createHash('sha256').update(plaintext).digest('hex') : null,
    key_prefix: str(first(record.prefix), 40) || (plaintext ? plaintext.slice(0, 10) : null),
    masked: str(first(record.masked), 120),
    status: str(first(record.status), 40) || 'pending',
    activation_state: str(first(record.activationState), 40),
    created_at: ts(first(record.createdAt)),
    expires_at: ts(first(record.expiresAt)),
    revoked_at: ts(first(record.revokedAt)),
    last_used_at: ts(first(record.lastUsedAt)),
    extra: record
  };
}

function mapNotification(row, key) {
  const record = isPlainObject(row) ? row : {};
  return {
    id: str(first(record.id, key), 200),
    username: str(first(record.user, record.username), 150),
    type: str(first(record.type), 60) || 'system',
    title: str(first(record.title), 300),
    body: str(first(record.message, record.body, record.text), 4000),
    meta: isPlainObject(record.meta) ? record.meta : {},
    read_at: ts(first(record.readAt, record.seenAt)) || (record.read === true ? new Date().toISOString() : null),
    created_at: ts(first(record.createdAt, record.created_at, record.timestamp)),
    extra: record
  };
}

function mapSupportMessage(row, key, chatKey) {
  const record = isPlainObject(row) ? row : {};
  const username = str(first(record.user, record.username), 150) || chatKey;
  return {
    id: str(first(record.id, key), 200),
    chat_id: str(first(record.chatId, chatKey), 200) || String(chatKey || ''),
    username,
    sender_role: str(first(record.from, record.sender, record.role), 20) || 'user',
    body: str(first(record.message, record.body, record.text), 4000),
    created_at: ts(first(record.createdAt, record.created_at, record.timestamp)),
    read_by_admin: bool(first(record.readByAdmin), false),
    read_by_user: bool(first(record.readByUser), false),
    extra: record
  };
}

// ---------------------------------------------------------------------------
// SQL helpers
// ---------------------------------------------------------------------------
function upsertSql(table, row, conflictTarget = 'id') {
  const columns = Object.keys(row).filter(name => row[name] !== undefined);
  const placeholders = columns.map((_, i) => `$${i + 1}`);
  const updates = columns.filter(name => name !== conflictTarget).map(name => `${name} = EXCLUDED.${name}`);
  const sql = `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})
    ON CONFLICT (${conflictTarget}) DO UPDATE SET ${updates.join(', ')}`;
  return { sql, values: columns.map(name => row[name]) };
}

const BATCH = 400;

async function upsertRows(client, table, rows, conflictTarget = 'id') {
  let written = 0;
  for (let i = 0; i < rows.length; i += BATCH) {
    const chunk = rows.slice(i, i + BATCH).filter(row => row && Object.keys(row).length);
    if (!chunk.length) continue;
    // One statement per chunk keeps the round trips low under a full-catalog write.
    for (const row of chunk) {
      const { sql, values } = upsertSql(table, row, conflictTarget);
      await client.query(sql, values);
      written++;
    }
  }
  return written;
}

function collectionRows(root, value) {
  if (Array.isArray(value)) {
    return value.map((row, index) => [String(row && (row._key || row.id || row.orderId) || 'row_' + index), row]);
  }
  if (isPlainObject(value)) return Object.entries(value);
  return [];
}

// ---------------------------------------------------------------------------
// write application
// ---------------------------------------------------------------------------
async function applyDocument(client, path, value) {
  await client.query(
    `INSERT INTO documents (path, value, updated_at) VALUES ($1, $2::jsonb, now())
     ON CONFLICT (path) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
    [path, JSON.stringify(value === undefined ? null : value)]
  );
  // Settings roots are also mirrored into the settings table so they can be read
  // with a single indexed lookup instead of a documents scan.
  if (path === 'settings' || path === 'catalogSettings' || path === 'statsState' || path === 'orderAuditState' || path.startsWith('providers/')) {
    await client.query(
      `INSERT INTO settings (key, value, updated_at) VALUES ($1, $2::jsonb, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      ['root:' + path, JSON.stringify(value === undefined ? null : value)]
    );
  }
}

const CATALOG_SOURCE_BY_ROOT = { services: 'services', adminFreeServices: 'free', manualServices: 'manual', providerServices: 'provider' };

async function applyCollectionRoot(client, root, spec, value) {
  const entries = collectionRows(root, value);
  const hash = hashOf(value);
  const previous = await client.query('SELECT hash FROM root_state WHERE path = $1', [root]);
  if (previous.rowCount && previous.rows[0].hash === hash) {
    return { skipped: true, rows: 0 };
  }
  // Roots without a mapper are stored as documents, one row per child key.
  if (!spec.map || spec.table === 'documents') {
    for (const [key, record] of entries) {
      await applyDocument(client, root + '/' + key, record);
    }
    await client.query(
      `INSERT INTO root_state (path, hash, row_count, updated_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (path) DO UPDATE SET hash = EXCLUDED.hash, row_count = EXCLUDED.row_count, updated_at = now()`,
      [root, hash, entries.length]
    );
    return { skipped: false, rows: entries.length };
  }
  const keys = [];
  const rows = [];
  for (const [key, record] of entries) {
    if (!isPlainObject(record) && !Array.isArray(record)) continue;
    const mapped = spec.map(record, key);
    const row = { ...mapped };
    if (spec.table === 'users') { if (!row.username) row.username = String(key); }
    else if (spec.table === 'catalog_categories') { if (!row.key) row.key = String(key); }
    else if (row.id === undefined || row.id === null || row.id === '') row.id = String(key);
    rows.push(row);
    keys.push(String(spec.table === 'users' ? row.username : spec.table === 'catalog_categories' ? row.key : row.id));
  }
  const conflict = spec.table === 'users' ? 'username' : spec.table === 'catalog_categories' ? 'key' : 'id';
  const written = await upsertRows(client, spec.table, rows, conflict);
  // Delete rows that vanished from the root. Catalog rows are scoped to their own
  // source so the four catalog roots cannot delete each other's services.
  const realKeys = keys.filter(Boolean);
  const source = CATALOG_SOURCE_BY_ROOT[root];
  if (realKeys.length) {
    if (source) {
      await client.query(`DELETE FROM ${spec.table} WHERE source = $1 AND ${conflict} <> ALL($2::text[])`, [source, realKeys]);
    } else {
      await client.query(`DELETE FROM ${spec.table} WHERE ${conflict} <> ALL($1::text[])`, [realKeys]);
    }
  }
  if (spec.table === 'users' && rows.length) {
    for (const row of rows) {
      await client.query(
        `INSERT INTO wallets (username, balance_units, updated_at) VALUES ($1, $2, now())
         ON CONFLICT (username) DO UPDATE SET balance_units = EXCLUDED.balance_units, updated_at = now()`,
        [row.username, row.balance_units || 0]
      );
    }
  }
  await client.query(
    `INSERT INTO root_state (path, hash, row_count, updated_at) VALUES ($1, $2, $3, now())
     ON CONFLICT (path) DO UPDATE SET hash = EXCLUDED.hash, row_count = EXCLUDED.row_count, updated_at = now()`,
    [root, hash, rows.length]
  );
  return { skipped: false, rows: written };
}

async function applySingleRow(client, root, spec, key, record) {
  if (!spec.map || spec.table === 'documents' || !isPlainObject(record)) {
    await applyDocument(client, root + '/' + key, record);
    return { rows: 1 };
  }
  const mapped = spec.map(record, key);
  const row = { ...mapped };
  if (spec.table === 'users') row.username = row.username || String(key);
  else if (spec.table === 'catalog_categories') row.key = row.key || String(key);
  else if (!row.id) row.id = String(key);
  const conflict = spec.table === 'users' ? 'username' : spec.table === 'catalog_categories' ? 'key' : 'id';
  const { sql, values } = upsertSql(spec.table, row, conflict);
  await client.query(sql, values);
  if (spec.table === 'users') {
    // Wallet balance is the canonical copy of users.balance_units.
    await client.query(
      `INSERT INTO wallets (username, balance_units, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (username) DO UPDATE SET balance_units = EXCLUDED.balance_units, updated_at = now()`,
      [row.username, row.balance_units || 0]
    );
  }
  return { rows: 1 };
}

async function applyRemove(client, root, spec, key) {
  if (spec.kind === 'collection' && spec.table !== 'documents') {
    const column = spec.table === 'users' ? 'username' : spec.table === 'catalog_categories' ? 'key' : 'id';
    await client.query(`DELETE FROM ${spec.table} WHERE ${column} = $1`, [key]);
    if (spec.table === 'users') await client.query('DELETE FROM wallets WHERE username = $1', [key]);
    return { rows: 1 };
  }
  await client.query('DELETE FROM documents WHERE path = $1', [root + '/' + key]);
  return { rows: 1 };
}

async function applyChatMessage(client, chatKey, messageKey, record) {
  const row = mapSupportMessage(record, messageKey, chatKey);
  const { sql, values } = upsertSql('support_messages', row, 'id');
  await client.query(sql, values);
  await client.query(
    `INSERT INTO support_chats (id, username, status, last_message_at, unread_admin, unread_user, updated_at)
     VALUES ($1, $2, 'open', COALESCE($3, now()), $4, $5, now())
     ON CONFLICT (id) DO UPDATE SET
       last_message_at = GREATEST(COALESCE(support_chats.last_message_at, to_timestamp(0)), COALESCE(EXCLUDED.last_message_at, to_timestamp(0))),
       unread_admin = support_chats.unread_admin + CASE WHEN EXCLUDED.unread_admin > 0 THEN 1 ELSE 0 END,
       unread_user = support_chats.unread_user + CASE WHEN EXCLUDED.unread_user > 0 THEN 1 ELSE 0 END,
       updated_at = now()`,
    [row.chat_id, row.username, row.created_at, row.sender_role === 'user' && !row.read_by_admin ? 1 : 0, row.sender_role !== 'user' && !row.read_by_user ? 1 : 0]
  );
  return { rows: 1 };
}

/**
 * Apply one journaled change to Postgres. Runs inside a transaction opened by
 * the caller (store.js).
 */
async function applyChange(client, change) {
  const op = String(change.op || 'set');
  const parts = pathParts(change.path);
  if (!parts.length) return { skipped: true };

  // chats/<user>/<message>
  if (parts[0] === 'chats') {
    if (op === 'remove') {
      if (parts.length === 1) {
        await client.query('DELETE FROM support_messages');
        await client.query('DELETE FROM support_chats');
      } else if (parts.length === 2) {
        await client.query('DELETE FROM support_messages WHERE chat_id = $1', [parts[1]]);
        await client.query('DELETE FROM support_chats WHERE id = $1', [parts[1]]);
      } else {
        await client.query('DELETE FROM support_messages WHERE id = $1', [parts[2]]);
      }
      return { rows: 1 };
    }
    if (parts.length === 1) {
      // whole chats root replaced: one row per message
      let rows = 0;
      for (const [chatKey, thread] of Object.entries(isPlainObject(change.value) ? change.value : {})) {
        if (!isPlainObject(thread)) continue;
        for (const [messageKey, message] of Object.entries(thread)) {
          if (!isPlainObject(message)) continue;
          rows += (await applyChatMessage(client, chatKey, messageKey, message)).rows;
        }
      }
      return { rows };
    }
    if (parts.length === 2) {
      const thread = isPlainObject(change.value) ? change.value : {};
      let rows = 0;
      for (const [messageKey, message] of Object.entries(thread)) {
        if (!isPlainObject(message)) continue;
        rows += (await applyChatMessage(client, parts[1], messageKey, message)).rows;
      }
      return { rows };
    }
    if (op === 'patch') {
      const current = await client.query('SELECT extra FROM support_messages WHERE id = $1', [parts[2]]);
      const merged = { ...(current.rows[0] ? current.rows[0].extra : {}), ...(isPlainObject(change.value) ? change.value : {}) };
      return applyChatMessage(client, parts[1], parts[2], merged);
    }
    return applyChatMessage(client, parts[1], parts[2], change.value);
  }

  const spec = ROOTS[parts[0]];
  if (!spec) {
    // Unknown root: keep it as a document so nothing is ever lost.
    const path = parts.join('/');
    if (op === 'remove') {
      await client.query('DELETE FROM documents WHERE path = $1', [path]);
      return { rows: 1 };
    }
    await applyDocument(client, path, change.value);
    return { rows: 1 };
  }

  if (spec.kind === 'document') {
    const path = parts.join('/');
    if (op === 'remove') {
      await client.query('DELETE FROM documents WHERE path = $1', [path]);
      await client.query('DELETE FROM settings WHERE key = $1', ['root:' + path]);
      return { rows: 1 };
    }
    if (op === 'patch' && isPlainObject(change.value)) {
      const current = await client.query('SELECT value FROM documents WHERE path = $1', [path]);
      const merged = { ...(current.rows[0] && isPlainObject(current.rows[0].value) ? current.rows[0].value : {}), ...change.value };
      await applyDocument(client, path, merged);
      return { rows: 1 };
    }
    await applyDocument(client, path, change.value);
    return { rows: 1 };
  }

  if (spec.kind === 'nested') {
    const path = parts.join('/');
    if (op === 'remove') {
      await client.query('DELETE FROM documents WHERE path = $1', [path]);
      return { rows: 1 };
    }
    await applyDocument(client, path, change.value);
    return { rows: 1 };
  }

  // collection
  if (parts.length === 1) {
    if (op === 'remove') {
      await client.query(`DELETE FROM ${spec.table}`);
      if (spec.table === 'users') await client.query('DELETE FROM wallets');
      return { rows: 1 };
    }
    return applyCollectionRoot(client, parts[0], spec, change.value);
  }

  const key = parts.slice(1).join('/');
  if (op === 'remove') return applyRemove(client, parts[0], spec, key);
  if (op === 'patch') {
    // A patch on a single row merges into the stored original before projection.
    const column = spec.table === 'users' ? 'username' : spec.table === 'catalog_categories' ? 'key' : 'id';
    const stored = await client.query(`SELECT extra FROM ${spec.table} WHERE ${column} = $1`, [key]);
    const merged = { ...(stored.rows[0] && isPlainObject(stored.rows[0].extra) ? stored.rows[0].extra : {}), ...(isPlainObject(change.value) ? change.value : {}) };
    return applySingleRow(client, parts[0], spec, key, merged);
  }
  return applySingleRow(client, parts[0], spec, key, change.value);
}

module.exports = {
  ROOTS,
  applyChange,
  applyDocument,
  mapUser,
  mapOrder,
  mapPayment,
  mapRefund,
  mapLedger,
  mapService,
  mapCategory,
  mapApiKey,
  mapNotification,
  mapSupportMessage,
  hashOf,
  pathParts
};
