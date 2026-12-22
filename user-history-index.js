'use strict';

// Small, deterministic indexes for a user's refund history.
// This module is intentionally dependency-free so it can be loaded before the
// HTTP server starts and cannot introduce a new install-time requirement.

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function ownerOf(value) {
  const row = asObject(value) || {};
  return String(row.user || row.username || row.userName || row.owner || '').trim();
}

function firstText(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && String(value).trim() !== '') return String(value).trim();
  }
  return '';
}

function refundIdentity(row, fallbackKey = '') {
  const id = firstText(row.id, row.refundId, row.refund_id, row.eventId, row.event_id, fallbackKey);
  if (id) return 'id:' + id;
  const order = firstText(row.orderId, row.siteOrderId, row.order_id, row.site_order_id);
  const provider = firstText(row.providerOrderId, row.smmpartyOrderId, row.provider_order_id);
  const created = firstText(row.createdAt, row.created_at, row.updatedAt, row.updated_at);
  const amount = Number(row.amountIQD ?? row.totalIQD ?? row.amount ?? 0);
  const status = firstText(row.status, row.refundState, row.state);
  return ['event', order, provider, created, Number.isFinite(amount) ? amount : 0, status].join('|');
}

function normalizeRefundRows(source, username, sourceName) {
  const owner = String(username || '').trim();
  const ownerKey = owner.toLowerCase();
  const entries = Array.isArray(source)
    ? source.map((row, index) => [String(index), row])
    : Object.entries(asObject(source) || {});
  const rows = [];

  for (const [key, raw] of entries) {
    const entry = asObject(raw);
    if (!entry) continue;
    const events = Array.isArray(entry.events) && entry.events.length
      ? entry.events
      : [entry];

    for (const rawEvent of events) {
      const event = asObject(rawEvent);
      if (!event) continue;
      const actualOwner = ownerOf(event) || ownerOf(entry);
      // Global refund collections must never leak another user's records.
      // Per-user snapshots may omit the owner field; the requested owner is
      // applied only to those entries because the snapshot itself is scoped.
      if (actualOwner && actualOwner.toLowerCase() !== ownerKey) continue;
      if (!actualOwner && sourceName === 'global') continue;

      const normalized = {
        ...entry,
        ...event,
        id: firstText(event.id, event.refundId, event.refund_id, key),
        user: actualOwner || owner,
        orderId: firstText(event.orderId, event.siteOrderId, event.order_id, entry.orderId, entry.siteOrderId, key),
      };
      delete normalized.events;
      rows.push({ key: refundIdentity(normalized, key), row: normalized });
    }
  }
  return rows;
}

function mergeUserRefundRows(userRefunds, globalRefundRows, username) {
  const owner = String(username || '').trim();
  if (!owner) return [];
  const merged = new Map();
  const sources = [
    ...normalizeRefundRows(userRefunds, owner, 'user'),
    ...normalizeRefundRows(globalRefundRows, owner, 'global'),
  ];

  for (const item of sources) {
    const previous = merged.get(item.key);
    if (!previous) {
      merged.set(item.key, item.row);
      continue;
    }
    const combined = { ...previous, ...item.row };
    for (const [key, value] of Object.entries(previous)) {
      if (combined[key] === undefined || combined[key] === null || combined[key] === '') combined[key] = value;
    }
    combined.user = owner;
    merged.set(item.key, combined);
  }
  return [...merged.values()];
}

function orderAliases(order) {
  const row = asObject(order) || {};
  const aliases = [
    firstText(row.id),
    firstText(row.siteOrderId),
    firstText(row.orderId),
    firstText(row.order_id),
    firstText(row.publicOrderNo),
    firstText(row.publicOrderNumber),
  ];
  const providerAliases = [
    firstText(row.providerOrderId),
    firstText(row.smmpartyOrderId),
    firstText(row.provider_order_id),
  ];
  return { aliases: [...new Set(aliases.filter(Boolean))], providerAliases: [...new Set(providerAliases.filter(Boolean))] };
}

function buildUserOrderLookup(orderRows, username) {
  const owner = String(username || '').trim().toLowerCase();
  const byId = new Map();
  const byProviderId = new Map();
  const rows = Array.isArray(orderRows) ? orderRows : [];

  for (const raw of rows) {
    const order = asObject(raw);
    if (!order || order.event) continue;
    const actualOwner = ownerOf(order).toLowerCase();
    if (owner && actualOwner && actualOwner !== owner) continue;
    const { aliases, providerAliases } = orderAliases(order);
    for (const alias of aliases) byId.set(alias, order);
    for (const alias of providerAliases) byProviderId.set(alias, order);
  }
  return { byId, byProviderId, owner };
}

function findOrderForRefund(refund, lookup) {
  const row = asObject(refund) || {};
  const index = lookup && typeof lookup === 'object' ? lookup : {};
  const byId = index.byId instanceof Map ? index.byId : new Map();
  const byProviderId = index.byProviderId instanceof Map ? index.byProviderId : new Map();
  const idCandidates = [row.orderId, row.siteOrderId, row.order_id, row.site_order_id, row.publicOrderNo, row.publicOrderNumber];
  for (const candidate of idCandidates) {
    const key = firstText(candidate);
    if (key && byId.has(key)) return byId.get(key);
  }
  const providerCandidates = [row.providerOrderId, row.smmpartyOrderId, row.provider_order_id];
  for (const candidate of providerCandidates) {
    const key = firstText(candidate);
    if (key && byProviderId.has(key)) return byProviderId.get(key);
  }
  return {};
}

module.exports = { mergeUserRefundRows, buildUserOrderLookup, findOrderForRefund };
