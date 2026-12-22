'use strict';

// Local, durable Realtime-Database-compatible JSON tree backed by SQLite.
// This deliberately implements the subset used by Sada Iraq's current server/UI.
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const FORBIDDEN = new Set(['__proto__', 'prototype', 'constructor']);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const jsonClone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value));

function normalizePath(input) {
  const raw = String(input ?? '').trim().replace(/^\/+|\/+$/g, '');
  if (!raw) return '';
  const parts = raw.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || FORBIDDEN.has(part) || /[.#$\[\]]/.test(part) || /[\u0000-\u001f\u007f]/.test(part))) {
    throw new Error('مسار قاعدة البيانات المحلية غير صالح.');
  }
  return parts.join('/');
}
function parseType(type, value) {
  if (type === 'object') return {};
  if (type === 'array') return [];
  if (type === 'null') return null;
  try { return JSON.parse(value); } catch { return null; }
}
function compareValues(a, b) {
  if (a === b) return 0;
  if (a === null || a === undefined) return -1;
  if (b === null || b === undefined) return 1;
  if (typeof a === 'number' && typeof b === 'number') return a < b ? -1 : 1;
  if (typeof a === 'boolean' || typeof b === 'boolean') return Number(a) - Number(b);
  const aa = String(a), bb = String(b);
  return aa < bb ? -1 : aa > bb ? 1 : 0;
}
function readChild(value, childPath) {
  if (!childPath || childPath === '.') return value;
  let cursor = value;
  for (const part of String(childPath).split('/').filter(Boolean)) {
    if (!cursor || typeof cursor !== 'object' || !own(cursor, part)) return null;
    cursor = cursor[part];
  }
  return cursor === undefined ? null : cursor;
}
function parseQueryValue(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function createLocalRtdb(options = {}) {
  const filename = path.resolve(String(options.filename || ''));
  if (!filename || filename === path.parse(filename).root) throw new Error('مسار ملف قاعدة البيانات المحلية مطلوب.');
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(filename);
  try { fs.chmodSync(filename, 0o600); } catch {}
  db.exec('PRAGMA busy_timeout=8000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS rtdb_nodes (
      path TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      value TEXT
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_rtdb_nodes_prefix ON rtdb_nodes(path);
    -- Fast equality lookups for Firebase child queries (user, username, status, etc.).
    -- This is a derived SQLite index only; it does not alter application data.
    CREATE INDEX IF NOT EXISTS idx_rtdb_nodes_scalar_value_path ON rtdb_nodes(value,path) WHERE kind='scalar';
    CREATE TABLE IF NOT EXISTS rtdb_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO rtdb_meta(key,value) VALUES ('schemaVersion','1');
    INSERT OR IGNORE INTO rtdb_meta(key,value) VALUES ('revision','0');
    INSERT OR IGNORE INTO rtdb_meta(key,value) VALUES ('importedFromFirebase','false');
  `);
  // A plain path order is sufficient for reconstruction: every parent path is a
  // lexical prefix of its descendants, so it is returned before its children.
  // Split the exact-node and descendant range into UNION ALL branches so SQLite
  // can merge the two primary-key scans in path order without a temporary sort.
  const selectTree = db.prepare("SELECT path,kind,value FROM rtdb_nodes WHERE path=? UNION ALL SELECT path,kind,value FROM rtdb_nodes WHERE path>=? AND path<? ORDER BY path");
  // The WITHOUT ROWID primary key already stores the whole tree in path order.
  const selectAll = db.prepare('SELECT path,kind,value FROM rtdb_nodes ORDER BY path');
  const getRevisionStmt = db.prepare("SELECT value FROM rtdb_meta WHERE key='revision'");
  const setRevisionStmt = db.prepare("UPDATE rtdb_meta SET value=? WHERE key='revision'");
  const getScopedRevisionStmt = db.prepare('SELECT value FROM rtdb_meta WHERE key=?');
  const setScopedRevisionStmt = db.prepare('INSERT INTO rtdb_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const deleteTreeStmt = db.prepare('DELETE FROM rtdb_nodes WHERE path=? OR (path>=? AND path<?)');
  const insertNodeStmt = db.prepare('INSERT INTO rtdb_nodes(path,kind,value) VALUES(?,?,?)');
  const insertParentStmt = db.prepare("INSERT OR IGNORE INTO rtdb_nodes(path,kind,value) VALUES(?, 'object', NULL)");
  const countTopLevelStmt = db.prepare("SELECT COUNT(*) AS n FROM rtdb_nodes WHERE path<>'' AND instr(path,'/')=0");
  const countSubtreeStmt = db.prepare("SELECT COUNT(*) AS n FROM rtdb_nodes WHERE path=? OR (path>=? AND path<?)");
  const countChildrenStmt = db.prepare("SELECT COUNT(*) AS n FROM rtdb_nodes WHERE path>=? AND path<? AND instr(substr(path,length(?)+1),'/')=0");
  const collectionFieldStatements = new Map();
  const collectionValueLookupStatements = new Map();
  function findCollectionKeysByFieldValue(pathname, fieldPath, expectedValue) {
    const p = normalizePath(pathname);
    const field = String(fieldPath || '').trim();
    if (!p || !field || expectedValue === undefined || expectedValue === null || (typeof expectedValue !== 'string' && typeof expectedValue !== 'number' && typeof expectedValue !== 'boolean')) return null;
    const parts = field.split('/');
    if (parts.some(part => !part || FORBIDDEN.has(part) || /[.#$\[\]\u0000-\u001f\u007f]/.test(part))) return null;
    const prefix = p + '/';
    const suffix = '/' + field;
    const signature = p + '\u0000' + field;
    let statement = collectionValueLookupStatements.get(signature);
    if (!statement) {
      statement = db.prepare(`
        SELECT DISTINCT
          substr(path, ?, instr(substr(path, ?), '/') - 1) AS record_key
        FROM rtdb_nodes
        WHERE kind='scalar' AND value=?
          AND path>=? AND path<?
          AND substr(path, -?)=?
        ORDER BY record_key
      `);
      collectionValueLookupStatements.set(signature, statement);
      if (collectionValueLookupStatements.size > 64) collectionValueLookupStatements.delete(collectionValueLookupStatements.keys().next().value);
    }
    const prefixStart = prefix.length + 1;
    const rows = statement.all(prefixStart, prefixStart, JSON.stringify(expectedValue), prefix, p + '0', suffix.length, suffix);
    return rows.map(row => String(row.record_key || '')).filter(Boolean);
  }
  function readCollectionRecords(pathname, fields = []) {
    const p = normalizePath(pathname);
    if (!p) throw new Error('جذر المجموعة مطلوب لقراءة سجلات قاعدة البيانات.');
    const names = [...new Set((Array.isArray(fields) ? fields : []).map(value => String(value || '').trim()).filter(Boolean))];
    if (!names.length) throw new Error('يجب تحديد الحقول المطلوبة لقراءة المجموعة بأمان.');
    for (const name of names) {
      const parts = name.split('/');
      if (parts.some(part => !part || FORBIDDEN.has(part) || /[.#$\[\]\u0000-\u001f\u007f]/.test(part))) throw new Error('اسم حقل المجموعة غير صالح.');
    }
    const signature = p + '\u0000' + names.join('\u0000');
    let statement = collectionFieldStatements.get(signature);
    if (!statement) {
      const placeholders = names.map(() => '?').join(',');
      statement = db.prepare(`
        SELECT
          substr(rest,1,instr(rest,'/')-1) AS record_key,
          substr(rest,instr(rest,'/')+1) AS field_name,
          kind,
          value
        FROM (
          SELECT substr(path, ?) AS rest, kind, value
          FROM rtdb_nodes
          WHERE path>=? AND path<?
        )
        WHERE instr(rest,'/')>0
          AND substr(rest,instr(rest,'/')+1) IN (${placeholders})
      `);
      collectionFieldStatements.set(signature, statement);
      if (collectionFieldStatements.size > 64) collectionFieldStatements.delete(collectionFieldStatements.keys().next().value);
    }
    const prefix = p + '/';
    const records = new Map();
    for (const row of statement.iterate(prefix.length + 1, prefix, p + '0', ...names)) {
      const key = String(row.record_key || '');
      const field = String(row.field_name || '');
      if (!key || !field) continue;
      let record = records.get(key);
      if (!record) { record = { _key: key }; records.set(key, record); }
      record[field] = parseType(row.kind, row.value);
    }
    return [...records.values()];
  }

  function getRevision() { return Number(getRevisionStmt.get()?.value || 0); }
  function bumpRevision() { setRevisionStmt.run(String(getRevision() + 1)); }
  function bumpRootRevision(root) {
    const name = String(root || '*').trim() || '*';
    const key = 'rootRevision:' + name;
    const current = Number(getScopedRevisionStmt.get(key)?.value || 0);
    setScopedRevisionStmt.run(key, String(current + 1));
  }
  function getRootRevision(pathname) {
    const normalized = normalizePath(pathname);
    const root = normalized ? normalized.split('/')[0] : '*';
    const scoped = Number(getScopedRevisionStmt.get('rootRevision:' + root)?.value || 0);
    const wildcard = root === '*' ? 0 : Number(getScopedRevisionStmt.get('rootRevision:*')?.value || 0);
    // Keep both counters: taking their numeric maximum can hide later root-local
    // writes whenever the global-import counter is larger than the root counter.
    return scoped + ':' + wildcard;
  }
  function flatten(value, basePath, insert = insertNodeStmt) {
    if (value === undefined) return;
    if (value === null) { insert.run(basePath, 'null', null); return; }
    if (Array.isArray(value)) {
      insert.run(basePath, 'array', null);
      for (let i = 0; i < value.length; i++) {
        if (value[i] !== undefined && value[i] !== null) flatten(value[i], basePath ? basePath + '/' + i : String(i), insert);
      }
      return;
    }
    if (value && typeof value === 'object') {
      insert.run(basePath, 'object', null);
      for (const [key, child] of Object.entries(value)) {
        if (FORBIDDEN.has(key) || /[.#$\[\]/\u0000-\u001f\u007f]/.test(key)) throw new Error('وجدت قاعدة البيانات مفتاحاً غير صالح: '+JSON.stringify(key)+' at '+basePath);
        if (child !== undefined && child !== null) flatten(child, basePath ? basePath + '/' + key : key, insert);
      }
      return;
    }
    insert.run(basePath, 'scalar', JSON.stringify(value));
  }
  // Rebuild a JSON subtree from streamed SQLite rows. Older code materialized every
  // row, then allocated two Maps proportional to node count. A depth-only stack is not
  // safe here: a sibling key containing '-' may sort before a nested '/' path. Keep one
  // map of reconstructed object/array nodes (never raw rows or scalar nodes) so every
  // parent remains addressable regardless of sibling ordering, while avoiding the two
  // full-size intermediate maps and row array that caused large memory spikes.
  function buildFromRows(rows, basePath) {
    let root = null;
    let rootInitialized = false;
    let seenAny = false;
    const objectsByPath = new Map();
    for (const row of rows) {
      seenAny = true;
      const full = String(row.path);
      if (full === basePath) {
        root = parseType(row.kind, row.value);
        rootInitialized = true;
        if (root && typeof root === 'object') objectsByPath.set(basePath, root);
        continue;
      }
      if (!rootInitialized) {
        // Preserve the former behaviour for an orphaned subtree with descendants but
        // no explicit base node: reconstruct an implicit object at the requested path.
        root = {};
        rootInitialized = true;
        objectsByPath.set(basePath, root);
      }
      const slash = full.lastIndexOf('/');
      const parentPath = slash < 0 ? '' : full.slice(0, slash);
      const parent = objectsByPath.get(parentPath);
      if (!parent || typeof parent !== 'object') continue;
      const leaf = slash < 0 ? full : full.slice(slash + 1);
      const value = parseType(row.kind, row.value);
      if (Array.isArray(parent)) {
        const index = Number(leaf);
        if (Number.isInteger(index) && index >= 0 && index < 1_000_000) parent[index] = value;
      } else {
        parent[leaf] = value;
      }
      if (value && typeof value === 'object') objectsByPath.set(full, value);
    }
    return seenAny ? root : null;
  }
  function getWithin(pathname) {
    const p = normalizePath(pathname);
    const prefix = p ? p + '/' : '';
    // Use an indexed lexical prefix range. substr(path,1,?) prevents SQLite from using
    // the path index and makes a per-user snapshot read scan every node in a large database.
    // '/' is the final character of the subtree prefix. Using prefix + U+FFFF
    // as an upper bound drops keys whose first character is supplementary Unicode
    // (for example an emoji), because SQLite's BINARY order is UTF-8 byte order.
    // Replacing the separator with its ASCII successor gives a strict upper bound
    // for every descendant while preserving the indexed range scan.
    const rows = p ? selectTree.iterate(p, prefix, p + '0') : selectAll.iterate();
    return buildFromRows(rows, p);
  }
  function deleteWithin(pathname) {
    const p = normalizePath(pathname);
    const prefix = p ? p + '/' : '';
    deleteTreeStmt.run(p, prefix, prefix + '\uFFFF');
  }
  function setWithin(pathname, value) {
    const p = normalizePath(pathname);
    deleteWithin(p);
    if (value !== null && value !== undefined) {
      const parts = p.split('/').filter(Boolean);
      let parent = '';
      for (const part of parts.slice(0, -1)) { parent = parent ? parent + '/' + part : part; insertParentStmt.run(parent); }
      flatten(value, p);
    }
    bumpRevision();
    bumpRootRevision(p ? p.split('/')[0] : '*');
  }
  function transaction(work) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
  function get(pathname = '') { return getWithin(pathname); }
  function set(pathname, value) { transaction(() => setWithin(pathname, value)); return value === undefined ? null : value; }
  function remove(pathname = '') { transaction(() => setWithin(pathname, null)); return null; }
  function patch(pathname = '', value = {}) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('بيانات التحديث المحلي يجب أن تكون كائناً.');
    transaction(() => {
      const root = normalizePath(pathname);
      for (const [key, next] of Object.entries(value)) {
        const target = normalizePath([root, key].filter(Boolean).join('/'));
        setWithin(target, next);
      }
    });
    return get(pathname);
  }
  function compareAndSet(pathname, expected, next) {
    return transaction(() => {
      const current = getWithin(pathname);
      if (JSON.stringify(current) !== JSON.stringify(expected)) return { committed: false, value: current };
      setWithin(pathname, next);
      return { committed: true, value: next };
    });
  }
  function runTransaction(pathname, mutator, maxRetries = 6) {
    for (let attempt = 0; attempt < Math.max(1, Math.min(12, Number(maxRetries) || 6)); attempt++) {
      const current = get(pathname);
      const decision = mutator(current);
      if (decision && typeof decision.then === 'function') throw new Error('دالة معاملة قاعدة البيانات يجب أن تكون متزامنة.');
      if (!decision || decision.write === false) return { ok: true, changed: false, value: current, result: decision?.result || {} };
      const out = compareAndSet(pathname, current, decision.value);
      if (out.committed) return { ok: true, changed: true, value: out.value, result: decision.result || {} };
    }
    throw new Error('تعذر تثبيت التعديل بسبب تغيّر البيانات بالتزامن؛ أعد المحاولة.');
  }
  // Apply an application mutation and append its Firebase outbox record in the same
  // SQLite transaction. This removes the crash window where local data could commit
  // but the cloud-sync journal had not yet been written.
  function mirrorWrite(operation, pathname, value, outboxPath, outboxRow) {
    const op=String(operation||'');
    const p=normalizePath(pathname);
    const queuePath=normalizePath(outboxPath);
    if(!['set','patch','remove'].includes(op))throw new Error('عملية المزامنة المحلية غير مدعومة.');
    if(!queuePath||!outboxRow||typeof outboxRow!=='object')throw new Error('سجل مزامنة Firebase غير صالح.');
    let result;
    transaction(()=>{
      if(op==='set') { setWithin(p,value); result=value===undefined?null:value; }
      else if(op==='remove') { setWithin(p,null); result=null; }
      else {
        if(!value||typeof value!=='object'||Array.isArray(value))throw new Error('بيانات التحديث المحلي يجب أن تكون كائناً.');
        for(const [key,next] of Object.entries(value))setWithin(normalizePath([p,key].filter(Boolean).join('/')),next);
        result=getWithin(p);
      }
      setWithin(queuePath,outboxRow);
    });
    return result;
  }
  function mirrorCompareAndSet(pathname, expected, next, outboxPath, outboxRow) {
    const p=normalizePath(pathname),queuePath=normalizePath(outboxPath);
    if(!queuePath||!outboxRow||typeof outboxRow!=='object')throw new Error('سجل مزامنة Firebase غير صالح.');
    return transaction(()=>{
      const current=getWithin(p);
      if(JSON.stringify(current)!==JSON.stringify(expected))return {committed:false,value:current};
      setWithin(p,next);
      setWithin(queuePath,outboxRow);
      return {committed:true,value:next};
    });
  }
  const directChildKeyStatements = new Map();
  const queryRecordKeysTable = 'sada_query_record_keys';
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS ${queryRecordKeysTable}(record_key TEXT PRIMARY KEY) WITHOUT ROWID;`);
  const clearQueryRecordKeysStmt = db.prepare(`DELETE FROM ${queryRecordKeysTable}`);
  const insertQueryRecordKeyStmt = db.prepare(`INSERT OR IGNORE INTO ${queryRecordKeysTable}(record_key) VALUES (?)`);

  function directChildKeys(pathname, options = {}) {
    const p = normalizePath(pathname);
    const prefix = p ? p + '/' : '';
    const upper = p ? p + '0' : '\uFFFF';
    const direction = String(options.direction || 'ASC').toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
    const limit = Number.isFinite(Number(options.limit)) ? Math.max(0, Math.floor(Number(options.limit))) : 0;
    const signature = direction + ':' + (limit > 0 ? 'limited' : 'all');
    let statement = directChildKeyStatements.get(signature);
    if (!statement) {
      statement = db.prepare(`
        SELECT DISTINCT CASE WHEN instr(rest,'/')=0 THEN rest ELSE substr(rest,1,instr(rest,'/')-1) END AS record_key
        FROM (
          SELECT substr(path, ?) AS rest
          FROM rtdb_nodes
          WHERE path>=? AND path<?
        )
        WHERE rest<>''
        ORDER BY record_key ${direction}
        ${limit > 0 ? 'LIMIT ?' : ''}
      `);
      directChildKeyStatements.set(signature, statement);
    }
    const args = limit > 0 ? [prefix.length + 1, prefix, upper, limit] : [prefix.length + 1, prefix, upper];
    return [...statement.iterate(...args)].map(row => String(row.record_key || '')).filter(Boolean);
  }

  function readRecordsByKeys(pathname, keys) {
    const p = normalizePath(pathname);
    const unique = [...new Set((Array.isArray(keys) ? keys : []).map(value => String(value ?? '')).filter(Boolean))];
    if (!unique.length) return {};
    const prefix = p ? p + '/' : '';
    clearQueryRecordKeysStmt.run();
    try {
      for (const key of unique) {
        if (key.includes('/') || FORBIDDEN.has(key) || /[.#$\\[\\]\u0000-\\u001f\u007f]/.test(key)) continue;
        insertQueryRecordKeyStmt.run(key);
      }
      const statement = db.prepare(`
        SELECT n.path,n.kind,n.value
        FROM rtdb_nodes AS n
        JOIN ${queryRecordKeysTable} AS q
          ON n.path=(? || q.record_key)
          OR (n.path >= (? || q.record_key || '/') AND n.path < (? || q.record_key || '0'))
        ORDER BY n.path
      `);
      const source = statement.iterate(prefix, prefix, prefix);
      function *relativeRows() {
        for (const row of source) yield { path: String(row.path).slice(prefix.length), kind: row.kind, value: row.value };
      }
      return buildFromRows(relativeRows(), '') || {};
    } finally {
      clearQueryRecordKeysStmt.run();
    }
  }

  function query(pathname, query = {}) {
    const p = normalizePath(pathname);
    const options = query && typeof query === 'object' ? query : {};
    const rawOrder = String(options.orderByChild || options.orderBy || '').replace(/^['"]|['"]$/g, '');
    const orderBy = rawOrder === '$key' || rawOrder === 'key' ? '$key' : rawOrder;
    const equalTo = options.equalTo !== undefined ? parseQueryValue(options.equalTo) : undefined;
    const startAt = options.startAt !== undefined ? parseQueryValue(options.startAt) : undefined;
    const endAt = options.endAt !== undefined ? parseQueryValue(options.endAt) : undefined;
    const isShallow = options.shallow === true || String(options.shallow || '').toLowerCase() === 'true';

    // Firebase shallow reads should return direct child keys only. This is used for
    // directory counts and must never reconstruct every user/profile below the root.
    if (isShallow) return Object.fromEntries(directChildKeys(p).map(key => [key, true]));

    let candidates = [];
    if (!orderBy || orderBy === '$key') {
      let direction = 'ASC';
      let limitHint = 0;
      if (options.limitToLast !== undefined && options.limitToFirst === undefined && startAt === undefined && endAt === undefined) {
        direction = 'DESC';
        limitHint = Math.max(0, Math.floor(Number(options.limitToLast) || 0));
      } else if (options.limitToFirst !== undefined && options.limitToLast === undefined && startAt === undefined && endAt === undefined) {
        direction = 'ASC';
        limitHint = Math.max(0, Math.floor(Number(options.limitToFirst) || 0));
      }
      candidates = directChildKeys(p, { direction, limit: limitHint }).map(key => ({ key, value: key }));
      if (equalTo !== undefined) candidates = candidates.filter(row => compareValues(row.key, equalTo) === 0);
      if (startAt !== undefined) candidates = candidates.filter(row => compareValues(row.key, startAt) >= 0);
      if (endAt !== undefined) candidates = candidates.filter(row => compareValues(row.key, endAt) <= 0);
      candidates.sort((a, b) => compareValues(a.key, b.key));
    } else if (orderBy !== '$value' && !orderBy.startsWith('$') && !orderBy.includes('[')) {
      // Read only the indexed child field needed for filtering/sorting. The previous
      // implementation called get(path) here, which rebuilt the entire users/orders
      // tree (including nested payloads) for every per-user query.
      if (equalTo !== undefined) {
        const matchingKeys = findCollectionKeysByFieldValue(p, orderBy, equalTo);
        if (matchingKeys !== null) {
          candidates = matchingKeys.map(key => ({ key, value: equalTo }));
        } else {
          const fieldRows = readCollectionRecords(p, [orderBy]);
          candidates = fieldRows.map(row => ({ key: String(row._key), value: row[orderBy] }));
          candidates = candidates.filter(row => compareValues(row.value, equalTo) === 0);
        }
      } else {
        const fieldRows = readCollectionRecords(p, [orderBy]);
        candidates = fieldRows.map(row => ({ key: String(row._key), value: row[orderBy] }));
      }
      if (startAt !== undefined) candidates = candidates.filter(row => compareValues(row.value, startAt) >= 0);
      if (endAt !== undefined) candidates = candidates.filter(row => compareValues(row.value, endAt) <= 0);
      candidates.sort((a, b) => compareValues(a.value, b.value) || compareValues(a.key, b.key));
    } else {
      // Keep complete Realtime Database compatibility for unusual $value queries.
      const root = get(p);
      if (!root || typeof root !== 'object') return null;
      let rows = Array.isArray(root) ? root.map((value, index) => [String(index), value]) : Object.entries(root);
      const field = orderBy === '$value' ? '$value' : orderBy;
      rows = rows.filter(([key, value]) => {
        const actual = field === '$value' ? value : readChild(value, field);
        return (equalTo === undefined || compareValues(actual, equalTo) === 0)
          && (startAt === undefined || compareValues(actual, startAt) >= 0)
          && (endAt === undefined || compareValues(actual, endAt) <= 0);
      });
      rows.sort((a, b) => compareValues(field === '$value' ? a[1] : readChild(a[1], field), field === '$value' ? b[1] : readChild(b[1], field)) || compareValues(a[0], b[0]));
      if (options.limitToFirst !== undefined) rows = rows.slice(0, Math.max(0, Number(options.limitToFirst) || 0));
      if (options.limitToLast !== undefined) rows = rows.slice(-Math.max(0, Number(options.limitToLast) || 0));
      const out = {};
      for (const [key, value] of rows) out[key] = value;
      return out;
    }
    if (options.limitToFirst !== undefined) candidates = candidates.slice(0, Math.max(0, Number(options.limitToFirst) || 0));
    if (options.limitToLast !== undefined) candidates = candidates.slice(-Math.max(0, Number(options.limitToLast) || 0));
    return readRecordsByKeys(p, candidates.map(row => row.key));
  }

  function importRoot(root, options = {}) {
    if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('جذر قاعدة البيانات المستوردة غير صالح.');
    const existing = Number(db.prepare('SELECT COUNT(*) AS n FROM rtdb_nodes').get()?.n || 0);
    if (existing && options.replace !== true) throw new Error('قاعدة البيانات المحلية تحتوي بيانات بالفعل؛ أوقفنا الاستيراد حتى لا نستبدلها.');
    transaction(() => {
      deleteWithin('');
      flatten(root, '');
      bumpRevision();
      // A full restore/import may replace every root without calling setWithin.
      // Bump the wildcard generation so all root-scoped caches become stale.
      bumpRootRevision('*');
      db.prepare("UPDATE rtdb_meta SET value='true' WHERE key='importedFromFirebase'").run();
      db.prepare("INSERT OR REPLACE INTO rtdb_meta(key,value) VALUES('importedAt',?)").run(new Date().toISOString());
    });
    return status();
  }
  function exportRoot() { return get('') || {}; }
  function countChildren(pathname = '') {
    const p = normalizePath(pathname);
    if (!p) return Number(countTopLevelStmt.get()?.n || 0);
    const prefix = p + '/';
    return Number(countChildrenStmt.get(prefix, p + '0', prefix)?.n || 0);
  }
  function countNodes(pathname = '') {
    const p = normalizePath(pathname);
    if (!p) return Number(db.prepare('SELECT COUNT(*) AS n FROM rtdb_nodes').get()?.n || 0);
    return Number(countSubtreeStmt.get(p, p + '/', p + '0')?.n || 0);
  }
  function countAtDepth(pathname, relativeDepth = 1) {
    const p = normalizePath(pathname);
    const depth = Math.floor(Number(relativeDepth));
    if (!p || !Number.isInteger(depth) || depth < 1 || depth > 12) return 0;
    const prefix = p + '/';
    const absoluteSegments = p.split('/').length + depth;
    const slashCount = absoluteSegments - 1;
    const row = db.prepare(`
      SELECT COUNT(*) AS n FROM rtdb_nodes
      WHERE path>=? AND path<?
        AND (length(path)-length(replace(path,'/','')))=?
    `).get(prefix, p + '0', slashCount);
    return Number(row?.n || 0);
  }
  function countPathGlob(pattern, exactSegments = 0) {
    const glob = String(pattern || '').trim();
    if (!glob || glob.startsWith('/') || glob.includes('..') || /[\\\u0000-\u001f\u007f]/.test(glob)) return 0;
    const wildcardPositions = ['*', '?', '['].map(char => glob.indexOf(char)).filter(index => index >= 0);
    const wildcardAt = wildcardPositions.length ? Math.min(...wildcardPositions) : -1;
    const literalPrefix = wildcardAt < 0 ? glob : glob.slice(0, wildcardAt);
    const slashAt = literalPrefix.lastIndexOf('/');
    const prefix = slashAt >= 0 ? literalPrefix.slice(0, slashAt + 1) : '';
    const depth = Math.floor(Number(exactSegments) || 0);
    const depthClause = Number.isInteger(depth) && depth > 0 && depth <= 16 ? " AND (length(path)-length(replace(path,'/','')))=?" : '';
    if (!prefix) return Number(db.prepare('SELECT COUNT(*) AS n FROM rtdb_nodes WHERE path GLOB ?' + depthClause).get(...(depthClause ? [glob, depth - 1] : [glob]))?.n || 0);
    return Number(db.prepare('SELECT COUNT(*) AS n FROM rtdb_nodes WHERE path>=? AND path<? AND path GLOB ?' + depthClause).get(...(depthClause ? [prefix, prefix.slice(0, -1) + '0', glob, depth - 1] : [prefix, prefix.slice(0, -1) + '0', glob]))?.n || 0);
  }
  function hasData() {
    // Recovery-mode detection only needs to know whether at least one durable node
    // exists. COUNT(*) scans the entire database and becomes extremely expensive
    // for large user/order archives during every process start.
    return !!db.prepare('SELECT 1 AS found FROM rtdb_nodes LIMIT 1').get();
  }
  function status() {
    const count = Number(db.prepare('SELECT COUNT(*) AS n FROM rtdb_nodes').get()?.n || 0);
    const top = db.prepare("SELECT path,kind FROM rtdb_nodes WHERE instr(path,'/')=0 AND path<>'' ORDER BY path").all();
    const meta = Object.fromEntries(db.prepare('SELECT key,value FROM rtdb_meta').all().map(row => [row.key, row.value]));
    let sizeBytes = 0; try { sizeBytes = fs.statSync(filename).size; } catch {}
    return { ready: true, engine: 'sqlite', file: filename, schemaVersion: String(meta.schemaVersion || '1'), revision: Number(meta.revision || 0), importedFromFirebase: meta.importedFromFirebase === 'true', importedAt: meta.importedAt || null, nodeCount: count, topLevelNodes: top.map(row => row.path), sizeBytes };
  }
  function backupTo(targetPath) {
    const target = path.resolve(String(targetPath || ''));
    if (!target || target === filename) throw new Error('مسار نسخة قاعدة البيانات غير صالح.');
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    try { fs.rmSync(target, { force: true }); } catch {}
    // VACUUM INTO creates a transactionally consistent standalone SQLite file (no WAL sidecars).
    db.prepare('VACUUM INTO ?').run(target);
    try { fs.chmodSync(target, 0o600); } catch {}
    return target;
  }
  function revision(pathname) { return pathname === undefined ? getRevision() : getRootRevision(pathname); }
  function close() { try { db.close(); } catch {} }
  return { filename, get, set, patch, remove, transaction: runTransaction, compareAndSet, mirrorWrite, mirrorCompareAndSet, query, readCollectionRecords, importRoot, exportRoot, countChildren, countNodes, countAtDepth, countPathGlob, hasData, status, revision, backupTo, close, _db: db };
}

module.exports = { createLocalRtdb, normalizePath };
