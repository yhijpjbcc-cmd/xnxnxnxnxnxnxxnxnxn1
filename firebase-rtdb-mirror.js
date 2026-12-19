'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const OUTBOX_ROOT = '__sadaLocal/firebaseOutbox';
const LOCAL_META_ROOT = '__sadaLocal/firebaseMirror';
const REMOTE_META_ROOT = '__sadaSystem/firebaseMirror';
const SCHEMA_VERSION = 1;
const DEFAULT_SCOPES = [
  'https://www.googleapis.com/auth/firebase.database',
  'https://www.googleapis.com/auth/userinfo.email',
  'https://www.googleapis.com/auth/cloud-platform'
];

function parseServiceAccount(options = {}) {
  let raw = String(options.serviceAccountJson || '').trim();
  if (!raw && options.serviceAccountBase64) {
    try { raw = Buffer.from(String(options.serviceAccountBase64).trim(), 'base64').toString('utf8'); }
    catch (_) { throw new Error('FIREBASE_SERVICE_ACCOUNT_BASE64 is not valid base64.'); }
  }
  if (!raw && options.serviceAccountFile) {
    const filename = path.resolve(String(options.serviceAccountFile));
    raw = fs.readFileSync(filename, 'utf8');
  }
  if (!raw && options.serviceAccount) return validateServiceAccount(options.serviceAccount);
  if (!raw) throw new Error('Firebase Service Account is not configured.');
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch (_) { throw new Error('Firebase Service Account JSON could not be parsed.'); }
  return validateServiceAccount(parsed);
}

function validateServiceAccount(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.type !== 'service_account') {
    throw new Error('The Firebase credential must be a service-account JSON file.');
  }
  const account = {
    project_id: String(value.project_id || '').trim(),
    client_email: String(value.client_email || '').trim(),
    private_key: String(value.private_key || '').replace(/\\n/g, '\n').trim(),
    token_uri: String(value.token_uri || 'https://oauth2.googleapis.com/token').trim()
  };
  if (!account.project_id || !account.client_email || !account.private_key || !account.private_key.includes('BEGIN PRIVATE KEY')) {
    throw new Error('Firebase Service Account is missing project_id, client_email, or private_key.');
  }
  if (!/^https:\/\//i.test(account.token_uri)) throw new Error('Firebase credential token_uri must use HTTPS.');
  crypto.createPrivateKey(account.private_key);
  return account;
}

function normalizeDatabaseUrl(value, allowEmulator = false) {
  let url;
  try { url = new URL(String(value || '').trim()); }
  catch (_) { throw new Error('FIREBASE_DATABASE_URL is missing or invalid.'); }
  if (url.protocol !== 'https:' && !(allowEmulator && url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw new Error('Firebase Realtime Database URL must use HTTPS.');
  }
  if (url.username || url.password || url.search || url.hash) throw new Error('Firebase Realtime Database URL must not contain credentials, query, or fragment.');
  const host = url.hostname.toLowerCase();
  const validFirebaseHost = host.endsWith('.firebaseio.com') || host.endsWith('.firebasedatabase.app') || (allowEmulator && ['127.0.0.1', 'localhost'].includes(host));
  if (!validFirebaseHost) throw new Error('The database URL must be a Firebase Realtime Database endpoint.');
  return url.origin.replace(/\/$/, '');
}

function encodePath(value) {
  return String(value || '').split('/').filter(Boolean).map(part => encodeURIComponent(part)).join('/');
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function clone(value) {
  if (value === undefined) return undefined;
  return typeof structuredClone === 'function' ? structuredClone(value) : JSON.parse(JSON.stringify(value));
}

// Merge policy for the one-time bridge: preserve every remote-only child, while the
// currently running application database wins on exact-key conflicts.
function recordArrayToMap(value) {
  if (!Array.isArray(value)) return null;
  if (!value.length) return {};
  if (!value.every(item => isPlainObject(item))) return null;
  const out = {};
  value.forEach((item, index) => {
    const key = String(item._k || item.key || item.id || item.orderId || item.transactionId || item.serviceId || ('row_' + index));
    const safeKey = key || ('row_' + index);
    const row = { ...item };
    delete row._k;
    out[safeKey] = row;
  });
  return out;
}

function mergePreferLocal(remote, local) {
  // Realtime Database represents a missing node as null, while the local SQLite
  // adapter also returns null for an absent path. Treat both null and undefined
  // as missing so cloud-only roots are preserved during the initial migration.
  if (local === undefined || local === null) return clone(remote);
  if (remote === undefined || remote === null) return clone(local);

  // Some older RTDB exports stored record collections as JSON arrays. The local
  // SQLite schema normalizes those collections into keyed objects. Convert only
  // arrays of records, then merge by stable record key so an empty local default
  // cannot erase cloud records and local copies still win exact-key conflicts.
  const remoteArrayMap = Array.isArray(remote) ? recordArrayToMap(remote) : null;
  const localArrayMap = Array.isArray(local) ? recordArrayToMap(local) : null;
  if (remoteArrayMap && isPlainObject(local)) return mergePreferLocal(remoteArrayMap, local);
  if (localArrayMap && isPlainObject(remote)) return mergePreferLocal(remote, localArrayMap);
  if (remoteArrayMap && localArrayMap) return mergePreferLocal(remoteArrayMap, localArrayMap);

  if (isPlainObject(remote) && isPlainObject(local)) {
    const out = {};
    for (const key of new Set([...Object.keys(remote), ...Object.keys(local)])) {
      out[key] = Object.prototype.hasOwnProperty.call(local, key)
        ? mergePreferLocal(remote[key], local[key])
        : clone(remote[key]);
    }
    return out;
  }
  // Scalar values and non-record arrays remain atomic; the local value wins.
  return clone(local);
}

function equalJson(a, b) {
  return JSON.stringify(a === undefined ? null : a) === JSON.stringify(b === undefined ? null : b);
}

function createFirebaseRtdbMirror(options = {}) {
  let currentDb = options.db;
  if (!currentDb || typeof currentDb.get !== 'function' || typeof currentDb.set !== 'function') throw new Error('A local Realtime Database-compatible cache is required.');
  const databaseUrl = normalizeDatabaseUrl(options.databaseUrl, options.allowEmulator === true);
  const serviceAccount = parseServiceAccount(options);
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') throw new Error('Fetch API is unavailable in this Node.js runtime.');
  const logger = options.logger || console;
  const maxFlushBatch = Math.max(1, Math.min(250, Number(options.maxFlushBatch) || 40));
  const requestTimeoutMs = Math.max(3000, Math.min(60000, Number(options.requestTimeoutMs) || 15000));
  const scheduledFlushMs = Math.max(50, Math.min(5000, Number(options.scheduledFlushMs) || 180));

  let googleClient = options.googleClient || null;
  let tokenPromise = null;
  let attachedDb = null;
  let originalMethods = null;
  let flushPromise = null;
  let timer = null;
  let lastSuccessAt = null;
  let lastError = '';
  let lastBootstrapAt = null;
  let remoteReachable = false;
  let initialised = false;
  let closed = false;
  let totalSynced = 0;
  let lastSyncDurationMs = 0;
  let consecutiveFailures = 0;
  let lastQueuedAt = 0;

  function rawGet(p) { return (originalMethods?.get || currentDb.get).call(currentDb, p); }
  function rawSet(p, v) { return (originalMethods?.set || currentDb.set).call(currentDb, p, v); }
  function rawPatch(p, v) { return (originalMethods?.patch || currentDb.patch).call(currentDb, p, v); }
  function rawRemove(p) { return (originalMethods?.remove || currentDb.remove).call(currentDb, p); }

  async function accessToken() {
    if (options.tokenProvider) return String(await options.tokenProvider());
    if (!googleClient) {
      const { GoogleAuth } = require('google-auth-library');
      const auth = new GoogleAuth({ credentials: serviceAccount, scopes: DEFAULT_SCOPES });
      googleClient = await auth.getClient();
    }
    const result = await googleClient.getAccessToken();
    const token = typeof result === 'string' ? result : result?.token;
    if (!token) throw new Error('Google OAuth did not return an access token.');
    return token;
  }

  async function request(remotePath, method, value, timeoutMs = requestTimeoutMs, query = null) {
    const cleanPath = encodePath(remotePath);
    const queryString = query && typeof query === 'object' ? new URLSearchParams(Object.entries(query).map(([key,val])=>[key,String(val)])).toString() : '';
    const endpoint = databaseUrl + (cleanPath ? '/' + cleanPath + '.json' : '/.json') + (queryString ? '?' + queryString : '');
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
    try {
      const token = await accessToken();
      const response = await fetchImpl(endpoint, {
        method,
        headers: {
          Authorization: 'Bearer ' + token,
          Accept: 'application/json',
          ...(value !== undefined ? { 'Content-Type': 'application/json' } : {})
        },
        ...(value !== undefined ? { body: JSON.stringify(value) } : {}),
        signal: controller.signal,
        redirect: 'error'
      });
      const text = await response.text();
      let parsed = null;
      if (text) { try { parsed = JSON.parse(text); } catch (_) { parsed = text; } }
      if (!response.ok) {
        const detail = typeof parsed === 'string' ? parsed : (parsed?.error || parsed?.message || response.statusText);
        throw new Error('Firebase REST ' + method + ' failed (' + response.status + '): ' + String(detail || 'unknown error').slice(0, 220));
      }
      remoteReachable = true;
      return parsed;
    } catch (error) {
      remoteReachable = false;
      lastError = String(error?.message || error).slice(0, 300);
      throw error;
    } finally { clearTimeout(deadline); }
  }

  function reservedLocalPath(p) {
    const value = String(p || '').replace(/^\/+|\/+$/g, '');
    return value === '__sadaLocal' || value.startsWith('__sadaLocal/');
  }

  function createOutboxRow(operation, pathname, value) {
    const p = String(pathname || '').replace(/^\/+|\/+$/g, '');
    if (reservedLocalPath(p)) return null;
    const queuedAt = Math.max(Date.now(), lastQueuedAt + 1);
    lastQueuedAt = queuedAt;
    const id = queuedAt.toString(36) + '-' + crypto.randomBytes(9).toString('hex');
    const payload = value === undefined ? null : clone(value);
    const row = { id, operation, path: p, queuedAt, attempts: 0 };

    // Firebase REST multi-location PATCH payloads may use slash-delimited keys such
    // as {"categoryMeta/instagram": {...}}. A slash is a path separator in our
    // SQLite JSON-tree adapter, not a legal object key, so storing that PATCH object
    // directly inside the outbox row makes SQLite flatten it as an invalid path.
    // Keep only this special payload as a JSON scalar. Normal set/patch rows retain
    // the readable structured `value` field for backwards compatibility.
    const hasMultiLocationKeys = operation === 'patch' && isPlainObject(payload)
      && Object.keys(payload).some(key => key.includes('/'));
    if (hasMultiLocationKeys) {
      row.valueJson = JSON.stringify(payload);
      row.payloadEncoding = 'json-scalar-v1';
    } else {
      row.value = payload;
    }
    return row;
  }

  function readOutboxValue(row) {
    if (row && typeof row.valueJson === 'string') {
      try { return JSON.parse(row.valueJson); }
      catch (_) { throw new Error('Firebase outbox row contains invalid encoded JSON payload.'); }
    }
    // Backwards compatibility for outbox rows created by earlier releases.
    return row?.value;
  }

  function enqueue(operation, pathname, value) {
    const row=createOutboxRow(operation,pathname,value);
    if(!row)return null;
    rawSet(OUTBOX_ROOT + '/' + row.id, row);
    scheduleFlush();
    return row.id;
  }

  function applyAndEnqueue(operation, pathname, value, originalApply, syncOverride = null) {
    const sync = syncOverride || { operation, path: pathname, value };
    const row=createOutboxRow(sync.operation,sync.path,sync.value);
    if(!row)return originalApply();
    if(Array.isArray(sync.deletions) && sync.deletions.length) row.deletions = [...new Set(sync.deletions.map(String))];
    let result;
    if(typeof currentDb.mirrorWrite==='function')result=currentDb.mirrorWrite(operation,pathname,value,OUTBOX_ROOT+'/'+row.id,row);
    else { result=originalApply(); rawSet(OUTBOX_ROOT+'/'+row.id,row); }
    scheduleFlush();
    return result;
  }

  // Replacing a whole catalog root after provider sync used to send every service
  // record to Firebase even when only a handful of prices/status fields had changed.
  // Since SQLite has already applied the complete local replacement atomically,
  // mirror only top-level child changes as one RTDB multi-location PATCH.
  function objectReplacementPatch(pathname, nextValue) {
    const p = String(pathname || '').replace(/^\/+|\/+$/g, '');
    if (!p || reservedLocalPath(p) || !isPlainObject(nextValue)) return null;
    const previous = rawGet(p);
    if (!isPlainObject(previous)) return null;
    const patch = {};
    const deletions = [];
    for (const key of Object.keys(previous)) {
      if (!Object.prototype.hasOwnProperty.call(nextValue, key)) deletions.push(key);
    }
    for (const [key, value] of Object.entries(nextValue)) {
      if (!Object.prototype.hasOwnProperty.call(previous, key) || !equalJson(previous[key], value)) patch[key] = clone(value);
    }
    return Object.keys(patch).length || deletions.length
      ? { operation: 'patch', path: p, value: patch, deletions }
      : { unchanged: true };
  }

  function scheduleFlush() {
    if (closed || timer || flushPromise) return;
    const retryDelay = Math.min(30000, scheduledFlushMs * (consecutiveFailures ? Math.pow(2, Math.min(7, consecutiveFailures)) : 1));
    timer = setTimeout(() => {
      timer = null;
      flush().catch(error => logger.warn?.('[FIREBASE_MIRROR_FLUSH_DEFERRED]', String(error?.message || error).slice(0, 200)));
    }, retryDelay);
    timer.unref?.();
  }

  function queuedRows() {
    const root = rawGet(OUTBOX_ROOT);
    if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
    return Object.entries(root).filter(([, row]) => row && typeof row === 'object' && ['set', 'patch', 'remove'].includes(row.operation))
      .sort((a, b) => Number(a[1].queuedAt || 0) - Number(b[1].queuedAt || 0) || a[0].localeCompare(b[0]));
  }

  async function flush(options = {}) {
    if (flushPromise) return flushPromise;
    if (closed && options.allowClosed !== true) return { ok: false, pending: queuedRows().length, skipped: true };
    flushPromise = (async () => {
      const started = Date.now();
      let synced = 0;
      while (true) {
        const rows = queuedRows().slice(0, maxFlushBatch);
        if (!rows.length) break;
        for (const [id, row] of rows) {
          try {
            const pathName = String(row.path || '');
            const payload = readOutboxValue(row);
            if (row.operation === 'set') await request(pathName, 'PUT', payload, options.timeoutMs || requestTimeoutMs);
            else if (row.operation === 'patch') {
              const patchValue = { ...(payload && typeof payload === 'object' ? payload : {}) };
              for (const key of Array.isArray(row.deletions) ? row.deletions : []) patchValue[String(key)] = null;
              await request(pathName, 'PATCH', patchValue, options.timeoutMs || requestTimeoutMs);
            }
            else await request(pathName, 'DELETE', undefined, options.timeoutMs || requestTimeoutMs);
            rawRemove(OUTBOX_ROOT + '/' + id);
            synced++;
          } catch (error) {
            const latest = rawGet(OUTBOX_ROOT + '/' + id) || row;
            rawSet(OUTBOX_ROOT + '/' + id, { ...latest, attempts: Number(latest.attempts || 0) + 1, lastError: String(error?.message || error).slice(0, 220), lastAttemptAt: Date.now() });
            consecutiveFailures++;
            throw error;
          }
        }
      }
      consecutiveFailures = 0;
      totalSynced += synced;
      lastSuccessAt = new Date().toISOString();
      lastError = '';
      lastSyncDurationMs = Date.now() - started;
      return { ok: true, synced, pending: queuedRows().length, durationMs: lastSyncDurationMs, lastSuccessAt };
    })().finally(() => { flushPromise = null; if (queuedRows().length && !closed) scheduleFlush(); });
    return flushPromise;
  }

  function currentRootPaths(extra = []) {
    const roots = new Set();
    const excludedDerivedRoots = new Set(['platforms']);
    const includeRoot = name => !!name && !name.startsWith('__sadaLocal') && !name.startsWith('__sadaSystem') && !excludedDerivedRoots.has(name);
    for (const row of currentDb.status?.().topLevelNodes || []) {
      const name = String(row.path || row).trim();
      if (includeRoot(name)) roots.add(name);
    }
    for (const name of extra) {
      const first = String(name || '').split('/')[0].trim();
      if (includeRoot(first)) roots.add(first);
    }
    // These roots are part of Sada Iraq's known Realtime Database schema. Including
    // them also imports legacy data not yet present in the current SQLite snapshot.
    for (const name of [
      'users','orders','services','categoryMeta','providerServices','customShop','settings','providers',
      'payments','notifications','userNotifications','userNotificationSeen','balanceLedger','discountLedger','refunds','earnRequests','earnRequestsByUser',
      'apiKeys','apiServices','apiRefills','chats','pushTokens','pushNotifications','googleAccounts','freePoints',
      'freePointsLedger','transfers','adminFreeServices','adminFreeServiceGroups','manualServices','pricing',
      'statsState','catalogSettings','catalogOrder','providerFailures','quarantinedProviderServices','bots',
      'config','system','translations','emailChallenges','asiacellSessions','asiacellPendingByUser',
      'asiacellOperationLocks','orderUserSnapshots','orderAuditState','legacyImportState','legacyImportUsers',
      'legacyImportTransactions','databaseBackupStatus','databaseRestoreStatus','publicSiteOrderStatsCache'
    ]) roots.add(name);
    return [...roots].sort();
  }

  async function bootstrap(options = {}) {
    // Replay durable writes from the previous process before hydrating the cache.
    // Otherwise a crash-window outbox could be overwritten by the older remote snapshot.
    const pendingBeforeBootstrap = queuedRows().length;
    if (pendingBeforeBootstrap) await flush({ timeoutMs: options.timeoutMs || requestTimeoutMs });
    const remoteMarker = await request(REMOTE_META_ROOT, 'GET', undefined, options.timeoutMs || requestTimeoutMs);
    const isExistingMirror = Number(remoteMarker?.schemaVersion || 0) >= SCHEMA_VERSION;
    const previouslyManagedRoots = new Set(Array.isArray(remoteMarker?.rootPaths) ? remoteMarker.rootPaths.map(String) : []);
    // A shallow root listing imports legacy application roots unknown to this build without
    // downloading their full contents in one huge response. The large `platforms` node is a
    // derived legacy index; canonical services/category roots remain the synchronized source.
    const remoteTopLevel = await request('', 'GET', undefined, options.timeoutMs || requestTimeoutMs, { shallow: true });
    const remoteRootNames = remoteTopLevel && typeof remoteTopLevel === 'object' && !Array.isArray(remoteTopLevel) ? Object.keys(remoteTopLevel) : [];
    const roots = currentRootPaths([...(options.rootPaths || []), ...remoteRootNames]);
    let mergedRoots = 0, remoteOnlyRoots = 0, localOnlyRoots = 0, remoteWrites = 0, downloadedRoots = 0;
    const concurrency = Math.max(1, Math.min(8, Number(options.concurrency) || 4));
    let cursor = 0;
    async function worker() {
      while (cursor < roots.length) {
        const root = roots[cursor++];
        const localValue = rawGet(root);
        const remoteValue = await request(root, 'GET', undefined, options.timeoutMs || requestTimeoutMs);
        let finalValue;
        if (isExistingMirror) {
          // Firebase is authoritative after the first migration. Newly-created local roots
          // are uploaded; existing remote roots hydrate the local hot cache.
          if (remoteValue === null || remoteValue === undefined) {
            // A root already recorded in the prior marker and now missing remotely was
            // intentionally deleted; never resurrect it from a stale local container.
            if (previouslyManagedRoots.has(root)) finalValue = null;
            else {
              finalValue = localValue;
              if (localValue !== null && localValue !== undefined) {
                await request(root, 'PUT', localValue, options.timeoutMs || requestTimeoutMs);
                remoteWrites++;
              }
            }
          } else {
            finalValue = remoteValue;
            if (!equalJson(localValue, finalValue)) downloadedRoots++;
          }
        } else {
          finalValue = mergePreferLocal(remoteValue, localValue);
          if (remoteValue === null || remoteValue === undefined) localOnlyRoots++;
          else if (localValue === null || localValue === undefined) remoteOnlyRoots++;
          else mergedRoots++;
          if (finalValue !== null && finalValue !== undefined && !equalJson(remoteValue, finalValue)) {
            await request(root, 'PUT', finalValue, options.timeoutMs || requestTimeoutMs);
            remoteWrites++;
          }
        }
        if (finalValue === null || finalValue === undefined) rawRemove(root);
        else if (!equalJson(localValue, finalValue)) rawSet(root, finalValue);
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    const marker = {
      schemaVersion: SCHEMA_VERSION,
      initializedAt: new Date().toISOString(),
      projectId: serviceAccount.project_id,
      rootCount: roots.length,
      rootPaths: roots,
      firstMigration: !isExistingMirror,
      policy: isExistingMirror ? 'firebase-authoritative-cache-hydration' : 'merge-preserve-both-local-wins-conflicts',
      mergedRoots, remoteOnlyRoots, localOnlyRoots, remoteWrites, downloadedRoots
    };
    await request(REMOTE_META_ROOT, 'PUT', marker, options.timeoutMs || requestTimeoutMs);
    rawSet(LOCAL_META_ROOT, marker);
    lastBootstrapAt = marker.initializedAt;
    initialised = true;
    return marker;
  }

  function attach(targetDb = currentDb) {
    if (!targetDb) throw new Error('Cannot attach Firebase mirror without local database.');
    if (attachedDb && originalMethods) {
      for (const [name, original] of Object.entries(originalMethods)) attachedDb[name] = original;
    }
    attachedDb = targetDb;
    // raw helpers use the currently attached object, so update the closed-over db proxy
    // through the small mutable holder below.
    currentDb = targetDb;
    originalMethods = {};
    for (const name of ['get','set','patch','remove','compareAndSet','importRoot']) {
      if (typeof targetDb[name] === 'function') originalMethods[name] = targetDb[name];
    }
    const originals = originalMethods;
    targetDb.set = function(pathname, value) {
      const apply = () => originals.set.call(targetDb,pathname,value);
      const patch = objectReplacementPatch(pathname, value);
      if (patch?.unchanged) return apply();
      return applyAndEnqueue('set',pathname,value,apply,patch || null);
    };
    targetDb.patch = function(pathname, value) {
      return applyAndEnqueue('patch',pathname,value,()=>originals.patch.call(targetDb,pathname,value));
    };
    targetDb.remove = function(pathname) {
      return applyAndEnqueue('remove',pathname,null,()=>originals.remove.call(targetDb,pathname));
    };
    if (originals.compareAndSet) {
      targetDb.compareAndSet = function(pathname, expected, next) {
        const row=createOutboxRow('set',pathname,next);
        if(!row)return originals.compareAndSet.call(targetDb,pathname,expected,next);
        let result;
        if(typeof currentDb.mirrorCompareAndSet==='function')result=currentDb.mirrorCompareAndSet(pathname,expected,next,OUTBOX_ROOT+'/'+row.id,row);
        else {result=originals.compareAndSet.call(targetDb,pathname,expected,next);if(result?.committed)rawSet(OUTBOX_ROOT+'/'+row.id,row);}
        if(result?.committed)scheduleFlush();
        return result;
      };
    }
    if (originals.importRoot) {
      targetDb.importRoot = function(root, importOptions) {
        const result = originals.importRoot.call(targetDb, root, importOptions);
        // Import replaces the tree atomically. Queue per-root operations so the cloud
        // mirror receives a complete snapshot without attempting to serialize SQLite internals.
        for (const [key, value] of Object.entries(root || {})) enqueue('set', key, value);
        return result;
      };
    }
    return targetDb;
  }

  // Rebind after an in-place Telegram restore replaces the SQLite handle.
  function reattach(targetDb) {
    if (attachedDb && originalMethods) {
      for (const [name, original] of Object.entries(originalMethods)) attachedDb[name] = original;
    }
    attachedDb = null;
    originalMethods = null;
    return attach(targetDb);
  }

  async function verify(options = {}) {
    const timeoutMs = options.timeoutMs || requestTimeoutMs;
    const marker = await request(REMOTE_META_ROOT + '/schemaVersion', 'GET', undefined, timeoutMs);
    const id = 'probe_' + Date.now().toString(36) + '_' + crypto.randomBytes(6).toString('hex');
    const probePath = '__sadaSystem/healthChecks/' + id;
    const probe = { id, createdAt: new Date().toISOString(), purpose: 'sada-iraq-connectivity-and-write-permission' };
    let writeVerified = false, readVerified = false, deleteVerified = false;
    try {
      await request(probePath, 'PUT', probe, timeoutMs);
      writeVerified = true;
      const check = await request(probePath, 'GET', undefined, timeoutMs);
      readVerified = !!check && check.id === id;
      if (!readVerified) throw new Error('Firebase health probe read-back did not match the written record.');
    } finally {
      if (writeVerified) {
        await request(probePath, 'DELETE', undefined, timeoutMs);
        const afterDelete = await request(probePath, 'GET', undefined, timeoutMs);
        deleteVerified = afterDelete === null || afterDelete === undefined;
        if (!deleteVerified) throw new Error('Firebase health probe could not be removed.');
      }
    }
    return { ok: true, reachable: true, readVerified, writeVerified, deleteVerified, schemaVersion: Number(marker || 0), checkedAt: new Date().toISOString() };
  }

  function status() {
    let pending = 0;
    try { pending = queuedRows().length; } catch (_) {}
    return {
      enabled: true,
      initialized: initialised,
      connected: remoteReachable,
      projectId: serviceAccount.project_id,
      databaseHost: new URL(databaseUrl).host,
      pendingWrites: pending,
      totalSynced,
      lastSuccessAt,
      lastBootstrapAt,
      lastSyncDurationMs,
      lastError
    };
  }

  async function replaceFromLocal(options = {}) {
    const roots = currentRootPaths(options.rootPaths || []);
    // A restore is a complete replacement, not a merge. Include the roots recorded
    // by the previous mirror marker so roots removed from the restored archive are
    // deleted from Firebase rather than silently surviving as stale remote data.
    const previousMarker = await request(REMOTE_META_ROOT, 'GET', undefined, options.timeoutMs || requestTimeoutMs);
    const previousRoots = Array.isArray(previousMarker?.rootPaths)
      ? previousMarker.rootPaths.map(value => String(value || '').split('/')[0].trim()).filter(value => value && !value.startsWith('__sadaLocal') && !value.startsWith('__sadaSystem'))
      : [];
    const rootsToReplace = [...new Set([...roots, ...previousRoots])].sort();
    for (const root of rootsToReplace) {
      const value = rawGet(root);
      if (value === null || value === undefined) await request(root, 'DELETE', undefined, options.timeoutMs || requestTimeoutMs);
      else await request(root, 'PUT', value, options.timeoutMs || requestTimeoutMs);
    }
    await request(REMOTE_META_ROOT, 'PUT', { schemaVersion: SCHEMA_VERSION, restoredAt: new Date().toISOString(), projectId: serviceAccount.project_id, rootCount: roots.length, rootPaths: roots, policy: 'local-restore-authoritative' }, options.timeoutMs || requestTimeoutMs);
    return { ok: true, roots: roots.length, deletedStaleRoots: rootsToReplace.length - roots.length };
  }

  const api = {
    get db() { return currentDb; },
    attach,
    reattach,
    bootstrap,
    flush,
    replaceFromLocal,
    verify,
    status,
    async shutdown() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      return flush({ allowClosed: true, timeoutMs: Math.max(requestTimeoutMs, Number(options.shutdownTimeoutMs) || 20000) });
    }
  };
  return api;
}

module.exports = {
  OUTBOX_ROOT,
  LOCAL_META_ROOT,
  REMOTE_META_ROOT,
  SCHEMA_VERSION,
  parseServiceAccount,
  normalizeDatabaseUrl,
  mergePreferLocal,
  createFirebaseRtdbMirror
};
