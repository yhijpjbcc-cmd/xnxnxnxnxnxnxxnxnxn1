'use strict';

/**
 * Stable service identity resolver for provider catalog imports.
 *
 * Matching order is deliberately conservative:
 * 1) exact provider ID + provider service ID
 * 2) normalized provider ID + provider service ID
 * 3) provider service ID alone, only while that ID is globally unique and has
 *    never been marked ambiguous after a provider rename/migration.
 *
 * Re-registering a service key first removes its old index entries. This is
 * important when a provider is renamed: old exact/normalized identities must
 * not continue pointing at the row after it has moved to the new provider ID.
 */
function createProviderServiceIdentityIndex(normalizeProviderId) {
  if (typeof normalizeProviderId !== 'function') throw new TypeError('normalizeProviderId is required');

  const exact = new Map();       // identity -> Map(serviceKey -> entry)
  const normalized = new Map(); // normalized identity -> Map(serviceKey -> entry)
  const bySourceId = new Map();  // provider service ID -> Map(serviceKey -> entry)
  const byKey = new Map();
  const ambiguousSourceIds = new Set();

  const sourceIdOf = row => String(
    row?.providerServiceId || row?.smmpartyId || row?.sourceServiceId || row?.serviceId ||
    row?.provider_service_id || row?.service_id || ''
  ).trim();

  const identityOf = row => {
    const providerId = String(row?.providerId || '').trim();
    const sourceId = sourceIdOf(row);
    return providerId && sourceId ? providerId + '|' + sourceId : '';
  };

  const normalizedIdentityOf = (providerId, sourceId) => {
    const normalizedProvider = String(normalizeProviderId(providerId) || '').toLowerCase();
    const sid = String(sourceId || '').trim();
    return normalizedProvider && sid ? normalizedProvider + '|' + sid : '';
  };

  function bucketAdd(index, identity, entry) {
    if (!identity) return;
    let bucket = index.get(identity);
    if (!bucket) index.set(identity, bucket = new Map());
    bucket.set(entry.key, entry);
  }

  function bucketRemove(index, identity, key) {
    if (!identity) return;
    const bucket = index.get(identity);
    if (!bucket) return;
    bucket.delete(String(key));
    if (!bucket.size) index.delete(identity);
  }

  function unregister(key) {
    const serviceKey = String(key);
    const previous = byKey.get(serviceKey);
    if (!previous) return false;
    bucketRemove(exact, previous.identity, serviceKey);
    bucketRemove(normalized, previous.normalizedIdentity, serviceKey);
    bucketRemove(bySourceId, previous.sourceId, serviceKey);
    byKey.delete(serviceKey);
    return true;
  }

  function register(key, row, archived = false) {
    const serviceKey = String(key);
    unregister(serviceKey);
    const entry = {
      key: serviceKey,
      row,
      archived: archived === true,
      identity: identityOf(row),
      normalizedIdentity: normalizedIdentityOf(row?.providerId, sourceIdOf(row)),
      sourceId: sourceIdOf(row)
    };
    byKey.set(serviceKey, entry);
    bucketAdd(exact, entry.identity, entry);
    bucketAdd(normalized, entry.normalizedIdentity, entry);
    bucketAdd(bySourceId, entry.sourceId, entry);
    return entry;
  }

  function markSourceIdAmbiguous(sourceId) {
    const key = String(sourceId || '').trim();
    if (key) ambiguousSourceIds.add(key);
  }

  function getFirst(index, identity) {
    const bucket = identity ? index.get(identity) : null;
    if (!bucket || !bucket.size) return null;
    // Prefer an active catalog row over a quarantined/archive duplicate.
    for (const entry of bucket.values()) if (entry.archived !== true) return entry;
    return bucket.values().next().value || null;
  }

  function resolve(providerId, sourceId) {
    const pid = String(providerId || '').trim();
    const sid = String(sourceId || '').trim();
    const identity = pid && sid ? pid + '|' + sid : '';
    const normalizedIdentity = normalizedIdentityOf(pid, sid);

    const exactMatch = getFirst(exact, identity);
    const normalizedBucket = normalizedIdentity ? normalized.get(normalizedIdentity) : null;
    const normalizedMatch = normalizedBucket?.size === 1 ? normalizedBucket.values().next().value : null;
    const sourceBucket = sid ? bySourceId.get(sid) : null;
    const uniqueSourceMatch = sourceBucket?.size === 1 ? sourceBucket.values().next().value : null;
    const matchedByUniqueSource = !exactMatch && !normalizedMatch && !normalizedBucket?.size &&
      !ambiguousSourceIds.has(sid) && !!uniqueSourceMatch;

    const entry = exactMatch || normalizedMatch || (matchedByUniqueSource ? uniqueSourceMatch : null) || null;
    return {
      entry,
      key: entry?.key || '',
      row: entry?.row || null,
      archived: entry?.archived === true,
      matchedBy: exactMatch ? 'exact-provider-pair' : normalizedMatch ? 'normalized-provider-pair' :
        matchedByUniqueSource ? 'unique-provider-service-id' : 'new-service',
      matchedByUniqueSource
    };
  }

  return { sourceIdOf, identityOf, normalizedIdentityOf, register, unregister, resolve, markSourceIdAmbiguous };
}

module.exports = { createProviderServiceIdentityIndex };
