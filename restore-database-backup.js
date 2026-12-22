'use strict';

// Restore a Sada Iraq backup (encrypted .zip.enc or legacy plain .zip) into the data directory.
// Encrypted archives use AES-256-GCM with the deployment key (SADA_BACKUP_ENCRYPTION_KEY).
// Usage: SADA_DATA_DIR=/data node restore-database-backup.js backup.zip [--replace]
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');

const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 300 * 1024 * 1024;
function restoreEncryptionKey() {
  const raw = String(process.env.SADA_BACKUP_ENCRYPTION_KEY || process.env.SADA_ENCRYPTION_KEY || process.env.SESSION_SECRET || '').trim();
  if (raw.length < 16) return null;
  return crypto.createHash('sha256').update('sadairaq-backup-v2|' + raw).digest();
}
function decryptArchive(input) {
  const data = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  if (data.length >= 4 && data.readUInt32LE(0) === 0x04034b50) return data;
  if (data.length >= 8 && data.subarray(0, 8).toString('ascii') === 'SADAENC2') {
    const key = restoreEncryptionKey();
    if (!key) throw new Error('النسخة مشفّرة (AES-256-GCM) ولا يوجد مفتاح فك التشفير. اضبط SADA_BACKUP_ENCRYPTION_KEY بنفس قيمة الخدمة الأصلية ثم أعد المحاولة.');
    const iv = data.subarray(8, 20), tag = data.subarray(20, 36), body = data.subarray(36);
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      return Buffer.concat([decipher.update(body), decipher.final()]);
    } catch (_) {
      throw new Error('تعذر فك تشفير النسخة: المفتاح غير مطابق أو الملف تالف.');
    }
  }
  if (data.length >= 8 && data.subarray(0, 8).toString('ascii') === 'SADAENC1') {
    throw new Error('هذه نسخة ZIP.ENC قديمة بمفتاح غير مدعوم في هذا الإصدار. استخدم نسخة مشفّرة حديثة (.zip.enc) أو ZIP عادية.');
  }
  throw new Error('صيغة النسخة غير صحيحة؛ ارفع ملف ZIP أو ZIP.ENC الصادر من صدى العراق.');
}
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32Update(crc, buffer) {
  for (const byte of buffer) crc = CRC32_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return crc >>> 0;
}
function crc32(buffer) {
  return (crc32Update(0xFFFFFFFF, buffer) ^ 0xFFFFFFFF) >>> 0;
}
function isSensitiveServerFile(normalized) {
  return /(?:^|\/)\.sada-(?:database-backup-key|session-secret|encryption-key)$/i.test(normalized)
    || /(?:^|\/)\.env(?:\.|$)/i.test(normalized)
    || /(?:^|\/)(?:id_rsa|id_ed25519|private-key(?:\.[^/]*)?|firebase-service-account\.json|firebase-connection\.json)$/i.test(normalized)
    || /\.(?:pem|p12|pfx)$/i.test(normalized);
}
function readZipEntryDescriptors(buffer) {
  let eocd = -1;
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 65557); i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('ملف ZIP الداخلي غير صالح.');
  const disk = buffer.readUInt16LE(eocd + 4), cdDisk = buffer.readUInt16LE(eocd + 6);
  const count = buffer.readUInt16LE(eocd + 10), cdSize = buffer.readUInt32LE(eocd + 12), cdOffset = buffer.readUInt32LE(eocd + 16);
  if (disk || cdDisk || count > 2000 || cdOffset + cdSize > eocd) throw new Error('نسخة ZIP متعددة الأقراص أو كبيرة/غير مدعومة.');
  const descriptors = [], seenNames = new Set(); let pos = cdOffset, total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== 0x02014b50) throw new Error('فهرس ZIP تالف.');
    const flags = buffer.readUInt16LE(pos + 8), method = buffer.readUInt16LE(pos + 10), crc = buffer.readUInt32LE(pos + 16);
    const compressedSize = buffer.readUInt32LE(pos + 20), size = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28), extraLen = buffer.readUInt16LE(pos + 30), commentLen = buffer.readUInt16LE(pos + 32), offset = buffer.readUInt32LE(pos + 42);
    const nameEnd = pos + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > buffer.length) throw new Error('اسم أو بيانات فهرس ZIP غير مكتملة.');
    const name = buffer.subarray(pos + 46, nameEnd).toString('utf8');
    pos = nameEnd + extraLen + commentLen;
    const normalized = name.replace(/\\/g, '/');
    if (!name || name.startsWith('/') || /^[A-Za-z]:/.test(name) || normalized.split('/').includes('..') || /[\u0000-\u001f]/.test(name)) throw new Error('النسخة تحتوي مسار ملف غير آمن.');
    if (name.endsWith('/')) continue;
    if (seenNames.has(normalized)) throw new Error('النسخة تحتوي ملفاً مكرراً: ' + normalized);
    seenNames.add(normalized);
    if (flags & (0x0001 | 0x0040 | 0x2000)) throw new Error('الملف الداخلي «' + normalized + '» مشفّر بكلمة مرور. النسخ المدعومة يجب أن تكون ZIP عادية غير مشفّرة.');
    const unsupportedFlags = flags & ~(0x080E);
    if (unsupportedFlags) throw new Error('إعداد ZIP غير مدعوم في الملف الداخلي «' + normalized + '» (flags=0x' + flags.toString(16) + ').');
    if (![0, 8].includes(method)) throw new Error('طريقة ضغط غير مدعومة في الملف الداخلي «' + normalized + '» (method=' + method + ').');
    if (size > MAX_ENTRY_BYTES) throw new Error('الملف الداخلي «' + normalized + '» يتجاوز الحد الآمن لكل ملف.');
    total += size; if (total > MAX_TOTAL_UNCOMPRESSED_BYTES) throw new Error('الحجم الإجمالي لملفات ZIP بعد فك الضغط يتجاوز الحد الآمن ' + (MAX_TOTAL_UNCOMPRESSED_BYTES / 1024 / 1024) + ' MB.');
    if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== 0x04034b50) throw new Error('رأس ملف ZIP الداخلي تالف.');
    const localFlags = buffer.readUInt16LE(offset + 6), localMethod = buffer.readUInt16LE(offset + 8);
    const localNameLen = buffer.readUInt16LE(offset + 26), localExtraLen = buffer.readUInt16LE(offset + 28);
    const localNameStart = offset + 30, localNameEnd = localNameStart + localNameLen;
    if (localNameEnd + localExtraLen > buffer.length) throw new Error('رأس اسم ملف ZIP الداخلي غير مكتمل.');
    const localName = buffer.subarray(localNameStart, localNameEnd).toString('utf8').replace(/\\/g, '/');
    if (localName !== normalized || localMethod !== method || localFlags !== flags || (localFlags & ~(0x080E)) || (localFlags & (0x0001 | 0x0040 | 0x2000))) throw new Error('اسم أو إعدادات الملف المحلي لا تطابق فهرس ZIP أو تحتوي تشفيراً غير مسموح: ' + normalized);
    const dataStart = localNameEnd + localExtraLen, dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset || dataEnd > buffer.length) throw new Error('بيانات ملف داخل ZIP غير مكتملة أو تتداخل مع الفهرس.');
    descriptors.push({ name, normalized, method, crc, compressedSize, size, dataStart, dataEnd, sensitive: isSensitiveServerFile(normalized) });
  }
  if (pos !== cdOffset + cdSize) throw new Error('حجم فهرس ZIP لا يطابق محتواه.');
  return descriptors;
}
function unzipEntries(buffer) {
  const descriptors = readZipEntryDescriptors(buffer);
  const files = new Map(), skippedSensitiveFiles = [];
  for (const entry of descriptors) {
    const compressed = buffer.subarray(entry.dataStart, entry.dataEnd);
    const out = entry.method === 0 ? Buffer.from(compressed) : zlib.inflateRawSync(compressed, { maxOutputLength: MAX_ENTRY_BYTES });
    if (out.length !== entry.size || crc32(out) !== entry.crc) throw new Error('تعذر التحقق من سلامة الملف: ' + entry.normalized);
    if (entry.sensitive) skippedSensitiveFiles.push(entry.normalized);
    else files.set(entry.normalized, out);
  }
  Object.defineProperty(files, 'skippedSensitiveFiles', { value: skippedSensitiveFiles.slice(), enumerable: false, configurable: false });
  return files;
}
async function unzipEntriesToDirectory(buffer, outputRoot) {
  const { Readable, Transform } = require('node:stream');
  const { pipeline } = require('node:stream/promises');
  const descriptors = readZipEntryDescriptors(buffer);
  const files = new Map(), skippedSensitiveFiles = [];
  fs.mkdirSync(outputRoot, { recursive: true, mode: 0o700 });
  for (const entry of descriptors) {
    const target = safeTarget(outputRoot, entry.normalized);
    ensureSafeParent(outputRoot, target);
    const compressed = buffer.subarray(entry.dataStart, entry.dataEnd);
    let written = 0, checksum = 0xFFFFFFFF;
    const verifier = new Transform({
      transform(chunk, encoding, callback) {
        written += chunk.length;
        if (written > entry.size || written > MAX_ENTRY_BYTES) return callback(new Error('الملف الداخلي تجاوز الحجم المعلن أثناء فك الضغط: ' + entry.normalized));
        checksum = crc32Update(checksum, chunk);
        callback(null, chunk);
      }
    });
    try {
      const streams = [Readable.from([compressed])];
      if (entry.method === 8) streams.push(zlib.createInflateRaw());
      streams.push(verifier, fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }));
      await pipeline(...streams);
      if (written !== entry.size || ((checksum ^ 0xFFFFFFFF) >>> 0) !== entry.crc) throw new Error('تعذر التحقق من سلامة الملف بعد فك الضغط: ' + entry.normalized);
      if (entry.sensitive) skippedSensitiveFiles.push(entry.normalized);
      else files.set(entry.normalized, target);
    } catch (error) {
      try { fs.rmSync(target, { force: true }); } catch {}
      throw error;
    }
  }
  Object.defineProperty(files, 'skippedSensitiveFiles', { value: skippedSensitiveFiles.slice(), enumerable: false, configurable: false });
  return files;
}

function safeTarget(root, relative) {
  const normalized = String(relative || '').replace(/\\/g, '/');
  if (!normalized || normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized) || normalized.split('/').some(x => !x || x === '.' || x === '..')) throw new Error('مسار استعادة غير صالح.');
  const target = path.resolve(root, ...normalized.split('/'));
  const rel = path.relative(root, target);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('مسار الاستعادة خارج مجلد البيانات.');
  return target;
}
function assertSafeFilesystemPath(root, target) {
  const relative = path.relative(root, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('مسار الاستعادة خارج مجلد البيانات.');
  let cursor = root;
  try { const rootStat = fs.lstatSync(root); if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) throw new Error('مجلد البيانات غير آمن.'); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const parts = relative.split(path.sep);
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    try {
      const stat = fs.lstatSync(cursor);
      if (stat.isSymbolicLink()) throw new Error('تم رفض مسار استعادة يمر عبر رابط رمزي.');
      if (i < parts.length - 1 && !stat.isDirectory()) throw new Error('يوجد ملف يعترض مسار مجلد الاستعادة.');
      if (i === parts.length - 1 && !stat.isFile()) throw new Error('وجهة الاستعادة موجودة وليست ملفاً عادياً.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
function ensureSafeParent(root, target) {
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertSafeFilesystemPath(root, target);
}
function atomicCopy(source, target, root) {
  ensureSafeParent(root, target);
  const temporary = target + '.restore-tmp-' + crypto.randomBytes(6).toString('hex');
  try {
    fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL);
    try { fs.chmodSync(temporary, 0o600); } catch {}
    fs.renameSync(temporary, target);
  } finally { try { fs.rmSync(temporary, { force: true }); } catch {} }
}
function atomicWritePrivate(target, content) {
  const temporary = target + '.tmp-' + crypto.randomBytes(6).toString('hex');
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', 0o600);
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    fs.renameSync(temporary, target);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
    try { fs.rmSync(temporary, { force: true }); } catch {}
  }
}
function writeRollbackManifest(rollbackDir, manifest) {
  atomicWritePrivate(path.join(rollbackDir, 'rollback.json'), JSON.stringify(manifest, null, 2));
}
function rollbackRestore({ dataDir, rollbackToken }) {
  const root = path.resolve(dataDir);
  const token = String(rollbackToken || '');
  if (!/^\.restore-rollback-[a-f0-9]{16}$/.test(token)) throw new Error('رمز التراجع عن الاستعادة غير صالح.');
  const rollbackDir = path.join(root, token);
  if (path.dirname(rollbackDir) !== root || !fs.existsSync(rollbackDir)) throw new Error('ملفات التراجع عن الاستعادة غير موجودة.');
  const committedMarker = path.join(rollbackDir, 'COMMITTED');
  if (fs.existsSync(committedMarker)) throw new Error('تم اعتماد الاستعادة بالفعل؛ لا يمكن التراجع عن نسخة معتمدة.');
  const manifestPath = path.join(rollbackDir, 'rollback.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (manifest.product !== 'Sada Iraq Restore Rollback' || !Array.isArray(manifest.targets)) throw new Error('سجل التراجع عن الاستعادة غير صالح.');
  for (const item of [...manifest.targets].reverse()) {
    const target = safeTarget(root, item.relative);
    assertSafeFilesystemPath(root, target);
    if (item.existed) {
      const backup = safeTarget(rollbackDir, item.backup);
      if (!fs.existsSync(backup)) throw new Error('ملف أمان مفقود أثناء التراجع: ' + item.relative); const backupStat=fs.lstatSync(backup);if(backupStat.isSymbolicLink()||!backupStat.isFile())throw new Error('ملف أمان غير صالح أثناء التراجع: '+item.relative);
      atomicCopy(backup, target, root);
    } else {
      try { fs.rmSync(target, { force: true }); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  fs.rmSync(rollbackDir, { recursive: true, force: true });
  return { ok: true, rolledBack: true };
}
function finalizeRestore({ dataDir, rollbackToken }) {
  const root = path.resolve(dataDir), token = String(rollbackToken || '');
  if (!/^\.restore-rollback-[a-f0-9]{16}$/.test(token)) throw new Error('رمز إنهاء الاستعادة غير صالح.');
  const rollbackDir = path.join(root, token);
  if (path.dirname(rollbackDir) !== root) throw new Error('مجلد إنهاء الاستعادة غير صالح.');
  if (!fs.existsSync(path.join(rollbackDir, 'rollback.json'))) throw new Error('سجل التراجع غير موجود؛ لا يمكن اعتماد الاستعادة.');
  atomicWritePrivate(path.join(rollbackDir, 'COMMITTED'), new Date().toISOString());
  fs.rmSync(rollbackDir, { recursive: true, force: true });
  return { ok: true, finalized: true };
}
function recoverInterruptedRestores({ dataDir }) {
  const root=path.resolve(dataDir);if(!fs.existsSync(root))return {rolledBack:[],cleaned:[]};
  const rolledBack=[],cleaned=[];
  for(const name of fs.readdirSync(root)){
    if(!/^\.restore-rollback-[a-f0-9]{16}$/.test(name))continue;
    const dir=path.join(root,name),stat=fs.lstatSync(dir);
    if(stat.isSymbolicLink()||!stat.isDirectory())throw new Error('مجلد تراجع استعادة غير آمن: '+name);
    const committed=path.join(dir,'COMMITTED'),manifest=path.join(dir,'rollback.json');
    if(fs.existsSync(committed)){
      const markerStat=fs.lstatSync(committed);if(markerStat.isSymbolicLink()||!markerStat.isFile())throw new Error('علامة اعتماد الاستعادة غير صالحة: '+name);
      fs.rmSync(dir,{recursive:true,force:true});cleaned.push(name);continue;
    }
    if(!fs.existsSync(manifest)){
      // No rollback manifest means the transaction had not started mutating live files.
      fs.rmSync(dir,{recursive:true,force:true});cleaned.push(name);continue;
    }
    const manifestStat=fs.lstatSync(manifest);if(manifestStat.isSymbolicLink()||!manifestStat.isFile())throw new Error('سجل تراجع الاستعادة غير آمن: '+name);
    rollbackRestore({dataDir:root,rollbackToken:name});rolledBack.push(name);
  }
  return {rolledBack,cleaned};
}
function applyProviderCredentialSidecar(databasePath, sidecarBytes) {
  let payload;
  try { payload = JSON.parse(Buffer.from(sidecarBytes).toString('utf8')); }
  catch { throw new Error('ملف مفاتيح المزودين داخل النسخة غير صالح JSON.'); }
  if (!payload || payload.format !== 'sada-provider-credentials-v1' || !Array.isArray(payload.providers) || payload.providers.length > 500) {
    throw new Error('صيغة ملف مفاتيح المزودين غير مدعومة أو عدد المزودين غير صالح.');
  }
  const providerIdIsSafe = value => /^[A-Za-z0-9_-]{1,96}$/.test(String(value || ''));
  const deletedProviderIds = Array.isArray(payload.deletedProviderIds) ? [...new Set(payload.deletedProviderIds.map(String))] : [];
  if (deletedProviderIds.some(id => !providerIdIsSafe(id))) throw new Error('قائمة المزودين المحذوفين تحتوي معرّفاً غير صالح.');
  const deleted = new Set(deletedProviderIds);
  const normalizedProviders = [];
  const seen = new Set();
  for (const raw of payload.providers) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('سجل مزود غير صالح داخل ملف المفاتيح.');
    const id = String(raw.id || '').trim();
    const name = String(raw.name || id).trim().slice(0, 160);
    const url = String(raw.url || '').trim().slice(0, 2048);
    const key = String(raw.key || '').trim();
    if (!providerIdIsSafe(id) || seen.has(id)) throw new Error('معرّف مزود مكرر أو غير صالح داخل ملف المفاتيح.');
    if (raw.hasKey === true && !key) throw new Error('النسخة تعلن وجود مفتاح للمزود '+id+' لكن المفتاح غير موجود؛ أوقفنا الاستعادة دون إخفاء النقص.');
    if (key.length > 4096) throw new Error('مفتاح المزود '+id+' يتجاوز الحجم المسموح.');
    if (url) {
      let parsed; try { parsed = new URL(url); } catch { throw new Error('رابط API للمزود '+id+' غير صالح في النسخة.'); }
      if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('رابط API للمزود '+id+' غير مسموح.');
    }
    seen.add(id);
    normalizedProviders.push({ id, name, url, key, hasKey: !!key, credentialUnavailable: !key && (raw.credentialUnavailable===true||raw.hasKey===true), requestFormat: ['json','form','auto'].includes(String(raw.requestFormat||'').toLowerCase()) ? String(raw.requestFormat).toLowerCase() : 'auto', source: String(raw.source||'backup').slice(0,40), updatedAt: String(raw.updatedAt||'') });
  }
  const { createLocalRtdb } = require('./local-rtdb');
  const db = createLocalRtdb({ filename: databasePath });
  let restored = 0;
  const credentialUnavailable=[];
  try {
    const prior = db.get('providers/runtime');
    const runtime = prior && typeof prior === 'object' && !Array.isArray(prior) ? prior : {};
    // The credential sidecar is the complete provider snapshot for this backup.
    // Do not carry forward providers that were removed from the selected backup.
    const providers = {};
    for (const provider of normalizedProviders) {
      const previous = runtime.providers?.[provider.id] && typeof runtime.providers[provider.id] === 'object' ? runtime.providers[provider.id] : {};
      const previousHasCredential=previous.hasKey===true||!!String(previous.keyEncrypted||previous.encryptedKey||previous.key||previous.apiKey||'').trim();
      const unavailable=!provider.key&&(provider.credentialUnavailable||previousHasCredential);
      const merged = { ...previous, id: provider.id, name: provider.name || previous.name || provider.id, url: provider.url || previous.url || '', requestFormat: provider.requestFormat, source: provider.source || previous.source || 'backup', restoredFromPlainBackup: true, hasKey: provider.hasKey, credentialUnavailable: unavailable, requiresCredentialReentry: unavailable };
      if (provider.key) {
        merged.key = provider.key;
        merged.hasKey = true;
        merged.credentialUnavailable = false;
        merged.requiresCredentialReentry = false;
        delete merged.keyEncrypted;
        delete merged.encryptedKey;
        delete merged.apiKey;
      } else {
        delete merged.key;
        // A plaintext ZIP must never silently fall back to ciphertext from an old host.
        // Keep the provider's descriptive row, but require an explicit credential re-entry.
        delete merged.keyEncrypted;
        delete merged.encryptedKey;
        delete merged.apiKey;
        if(unavailable)credentialUnavailable.push(provider.id);
      }
      providers[provider.id] = merged;
      if (provider.key) restored++;
    }
    const activeCandidate = Array.isArray(payload.activeProviders) ? payload.activeProviders.map(String) : [];
    const activeProviders = activeCandidate.filter(id => providers[id] && providers[id].url && providers[id].key && providers[id].hasKey===true && providers[id].requiresCredentialReentry!==true && !deleted.has(id));
    const requestedActive = String(payload.activeProvider || '').trim();
    const activeProvider = activeProviders.includes(requestedActive) ? requestedActive : (activeProviders[0] || '');
    const next = {
      ...runtime,
      activeProvider,
      activeProviders,
      providers,
      deletedProviderIds,
      storedSecretFormat: 'plaintext-provider-backup-restore-pending-rewrap',
      providerCredentialsRestoredAt: new Date().toISOString()
    };
    db.set('providers/runtime', next);
    // Keep every compatibility root in sync with the sidecar snapshot. Older releases
    // read providers/deleted and providers/legacy.deletedProviderIds during hydration;
    // stale tombstones there could hide a provider that this backup just restored.
    const activeSet = new Set(activeProviders);
    const activeMap = Object.fromEntries(normalizedProviders.map(provider => [provider.id, activeSet.has(provider.id)]));
    const deletedMap = Object.fromEntries(deletedProviderIds.map(id => [id, true]));
    const catalog = Object.fromEntries(normalizedProviders.map(provider => [provider.id, {
      id: provider.id, name: provider.name, url: provider.url,
      requestFormat: provider.requestFormat, hasKey: !!provider.key,
      updatedAt: provider.updatedAt || ''
    }]));
    const legacyPrior = db.get('providers/legacy');
    const legacy = legacyPrior && typeof legacyPrior === 'object' && !Array.isArray(legacyPrior) ? legacyPrior : {};
    db.set('providers/legacy', {
      ...legacy,
      activeProvider,
      activeProviders,
      deletedProviderIds,
      providerCredentialsRestoredAt: next.providerCredentialsRestoredAt
    });
    db.set('providers/catalog', catalog);
    db.set('providers/secrets', {});
    db.set('providers/deleted', deletedMap);
    db.set('providers/active', activeProvider);
    db.set('providers/activeMap', activeMap);
    // This staged DB is copied as a single file; checkpoint all sidecar writes into the main DB file.
    db._db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally { db.close(); }
  return { restored, providerCount: normalizedProviders.length, credentialUnavailable };
}

function validateBackupManifest(manifest) {
  if (manifest.product !== 'Sada Iraq' || Number(manifest.archiveVersion) !== 1) throw new Error('هذه النسخة ليست نسخة قاعدة بيانات صدى العراق مدعومة.');
  return manifest;
}
function applyStagedRestore({ root, staging, manifest, stagedDb, entryPaths, skippedSensitiveFiles = [], replace = false }) {
  const databaseDir = path.join(root, 'database');
  fs.mkdirSync(databaseDir, { recursive: true, mode: 0o700 });
  const dbTarget = path.join(databaseDir, 'sadairaq.sqlite');
  const legacyDbTarget = path.join(root, 'sadairaq.sqlite');
  if (fs.existsSync(legacyDbTarget) && !fs.existsSync(dbTarget) && !replace) throw new Error('توجد قاعدة SQLite قديمة في جذر مجلد البيانات؛ انقلها إلى database/ أولاً أو استخدم استعادة مؤكدة بعد أخذ نسخة أمان.');
  if (fs.existsSync(dbTarget) && !replace) throw new Error('توجد قاعدة بيانات حالية. خذ نسخة منها ثم أعد الأمر مع --replace إذا كنت متأكداً.');
  let rollbackToken = '', applied = false;
  try {
    const providerSidecarPath = entryPaths.get('secrets/provider-credentials.json');
    const providerRestore = providerSidecarPath
      ? applyProviderCredentialSidecar(stagedDb, fs.readFileSync(providerSidecarPath))
      : { restored: 0, providerCount: 0, credentialUnavailable: [] };
    const check = new DatabaseSync(stagedDb, { readOnly: true });
    try {
      const integrity = check.prepare('PRAGMA integrity_check').get();
      if (String(integrity?.integrity_check || '').toLowerCase() !== 'ok') throw new Error('قاعدة SQLite المستعادة فشلت في اختبار integrity_check.');
      const table = check.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='rtdb_nodes'").get();
      if (!table) throw new Error('ملف SQLite لا يحتوي مخطط صدى العراق المتوقع.');
    } finally { check.close(); }
    const fileRows = [];
    for (const [name, staged] of entryPaths) {
      if (!name.startsWith('data/')) continue;
      const rel = name.slice(5); if (!rel) continue;
      const target = safeTarget(root, rel);
      if (rel === 'database/sadairaq.sqlite' || /^database\/sadairaq\.sqlite-(?:wal|shm)$/i.test(rel)) throw new Error('ملف النسخة يحتوي قاعدة SQLite مكررة ضمن مجلد data/.');
      assertSafeFilesystemPath(root, target);
      fileRows.push({ relative: rel, staged, target });
    }
    const archiveFiles = new Set(fileRows.map(row => row.relative));
    for (const relative of archiveFiles) {
      const parts = relative.split('/');
      for (let i = 1; i < parts.length; i++) {
        const parent = parts.slice(0, i).join('/');
        if (archiveFiles.has(parent)) throw new Error('النسخة تحتوي تعارضاً بين ملف ومجلد: ' + parent);
      }
    }
    let restoredFiles = 0, skippedFiles = 0;
    const restoredFileNames=[];
    if (!replace) {
      for (const row of fileRows) if (fs.existsSync(row.target)) skippedFiles++;
    }
    if (replace) {
      rollbackToken = '.restore-rollback-' + crypto.randomBytes(8).toString('hex');
      const rollbackDir = path.join(root, rollbackToken), backupDir = path.join(rollbackDir, 'files');
      try {
        fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
        const targets = [];
        const dbTargets = ['database/sadairaq.sqlite', 'database/sadairaq.sqlite-wal', 'database/sadairaq.sqlite-shm'];
        for (const relative of [...dbTargets, ...fileRows.map(x => x.relative)]) {
          const target = safeTarget(root, relative);
          assertSafeFilesystemPath(root, target);
          const existed = fs.existsSync(target);
          let backup = '';
          if (existed) {
            backup = 'files/' + String(targets.length).padStart(5, '0') + '.bin';
            const backupPath = safeTarget(rollbackDir, backup);
            fs.mkdirSync(path.dirname(backupPath), { recursive: true, mode: 0o700 });
            fs.copyFileSync(target, backupPath, fs.constants.COPYFILE_EXCL);
            try { fs.chmodSync(backupPath, 0o600); } catch {}
          }
          targets.push({ relative, existed, backup });
        }
        writeRollbackManifest(rollbackDir, { product: 'Sada Iraq Restore Rollback', version: 1, createdAt: new Date().toISOString(), targets });
      } catch (backupError) {
        try { fs.rmSync(rollbackDir, { recursive: true, force: true }); } catch {}
        rollbackToken = '';
        throw new Error('تعذر إنشاء نسخة التراجع الكاملة؛ لم يتم تغيير قاعدة البيانات: ' + String(backupError.message || backupError).slice(0, 180));
      }
    }
    try {
      const dbTemporary = dbTarget + '.restore-tmp-' + crypto.randomBytes(6).toString('hex');
      ensureSafeParent(root, dbTarget);
      try { fs.copyFileSync(stagedDb, dbTemporary, fs.constants.COPYFILE_EXCL); fs.renameSync(dbTemporary, dbTarget); }
      finally { try { fs.rmSync(dbTemporary, { force: true }); } catch {} }
      applied = true;
      if (replace) {
        for (const suffix of ['-wal', '-shm']) try { fs.rmSync(dbTarget + suffix, { force: true }); } catch {}
      }
      for (const row of fileRows) {
        if (!replace && fs.existsSync(row.target)) continue;
        atomicCopy(row.staged, row.target, root);
        restoredFiles++;
        restoredFileNames.push(row.relative);
      }
    } catch (applyError) {
      if (rollbackToken) {
        try { rollbackRestore({ dataDir: root, rollbackToken }); rollbackToken = ''; }
        catch (rollbackError) { applyError.rollbackToken = rollbackToken; applyError.message += '؛ فشل التراجع الكامل: ' + String(rollbackError.message || rollbackError).slice(0, 180); }
      }
      throw applyError;
    }
    return {
      ok: true,
      buildId: manifest.buildId,
      createdAt: manifest.createdAt,
      databasePath: dbTarget,
      restoredFiles,
      restoredFileNames,
      summary: manifest.summary&&typeof manifest.summary==='object'?manifest.summary:{},
      catalogStorage: String(manifest.catalogStorage||''),
      skippedFiles,
      skippedSensitiveFiles: skippedSensitiveFiles.slice(),
      providerCredentialsIncluded: entryPaths.has('secrets/provider-credentials.json'),
      providerCredentialsRestored: Number(providerRestore.restored || 0),
      restoredProviderCount: Number(providerRestore.providerCount || 0),
      providerCredentialsUnavailable: providerRestore.credentialUnavailable || [],
      replace,
      rollbackToken: rollbackToken || null
    };
  } finally {
    // The caller owns the staging directory and removes it only after the restore result is formed.
    void applied;
  }
}
function restore({ archivePath, dataDir, replace = false }) {
  const root = path.resolve(dataDir);
  if (!root || root === path.parse(root).root) throw new Error('SADA_DATA_DIR غير مضبوط على مجلد بيانات مخصص مثل /data.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const zip = decryptArchive(archivePath);
  const entries = unzipEntries(zip);
  const manifestBytes = entries.get('manifest.json');
  if (!manifestBytes) throw new Error('ملف manifest.json غير موجود.');
  const manifest = validateBackupManifest(JSON.parse(manifestBytes.toString('utf8')));
  const database = entries.get('database/sadairaq.sqlite') || entries.get('sadairaq.sqlite');
  if (!database || database.length < 100) throw new Error('ملف قاعدة SQLite غير موجود أو فارغ.');
  const staging = path.join(root, '.restore-staging-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const stagedDb = path.join(staging, 'sadairaq.sqlite');
    fs.writeFileSync(stagedDb, database, { mode: 0o600, flag: 'wx' });
    const entryPaths = new Map();
    for (const [name, bytes] of entries) {
      if (name === 'secrets/provider-credentials.json') {
        const staged = path.join(staging, 'provider-credentials.json');
        fs.writeFileSync(staged, bytes, { mode: 0o600, flag: 'wx' }); entryPaths.set(name, staged);
      } else if (name.startsWith('data/')) {
        const relative = name.slice(5); if (!relative) continue;
        const staged = safeTarget(staging, 'data/' + relative); ensureSafeParent(staging, staged);
        fs.writeFileSync(staged, bytes, { mode: 0o600, flag: 'wx' }); entryPaths.set(name, staged);
      }
    }
    entryPaths.set(entries.has('secrets/provider-credentials.json') ? 'secrets/provider-credentials.json' : 'database/sadairaq.sqlite', entries.has('secrets/provider-credentials.json') ? entryPaths.get('secrets/provider-credentials.json') : stagedDb);
    for (const [name, staged] of [...entryPaths]) if (name.startsWith('data/')) entryPaths.set(name, staged);
    if (!entryPaths.has('database/sadairaq.sqlite')) entryPaths.set('database/sadairaq.sqlite', stagedDb);
    return applyStagedRestore({ root, staging, manifest, stagedDb, entryPaths, skippedSensitiveFiles: entries.skippedSensitiveFiles || [], replace });
  } finally { try { fs.rmSync(staging, { recursive: true, force: true }); } catch {} }
}
async function restoreStreaming({ archivePath, dataDir, replace = false }) {
  const root = path.resolve(dataDir);
  if (!root || root === path.parse(root).root) throw new Error('SADA_DATA_DIR غير مضبوط على مجلد بيانات مخصص مثل /data.');
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  let zip = decryptArchive(archivePath);
  const staging = path.join(root, '.restore-staging-' + crypto.randomBytes(6).toString('hex'));
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 });
  try {
    const extractedRoot = path.join(staging, 'extracted');
    const entryPaths = await unzipEntriesToDirectory(zip, extractedRoot);
    // All ZIP entries are now on disk. Release the compressed upload before SQLite validation/copy.
    zip = null;
    const manifestPath = entryPaths.get('manifest.json');
    if (!manifestPath) throw new Error('ملف manifest.json غير موجود.');
    const manifest = validateBackupManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
    const stagedDb = entryPaths.get('database/sadairaq.sqlite') || entryPaths.get('sadairaq.sqlite');
    if (!stagedDb || fs.statSync(stagedDb).size < 100) throw new Error('ملف قاعدة SQLite غير موجود أو فارغ.');
    return applyStagedRestore({ root, staging, manifest, stagedDb, entryPaths, skippedSensitiveFiles: entryPaths.skippedSensitiveFiles || [], replace });
  } finally {
    zip = null;
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch {}
  }
}

if (require.main === module) {
  const archivePath = process.argv[2];
  const replace = process.argv.includes('--replace');
  try {
    if (!archivePath) throw new Error('الاستخدام: SADA_DATA_DIR=/data node restore-database-backup.js backup.zip [--replace]. يقبل النظام ZIP عادي فقط ولا يستخدم مفاتيح تشفير.');
    const result = restore({ archivePath, dataDir: process.env.SADA_DATA_DIR || process.env.DATA_DIR || '/data', replace });
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  } catch (error) { process.stderr.write('[RESTORE_FAILED] ' + String(error.message || error) + '\n'); process.exitCode = 1; }
}
module.exports = { decryptArchive, unzipEntries, unzipEntriesToDirectory, restore, restoreStreaming, rollbackRestore, finalizeRestore, recoverInterruptedRestores, MAX_ENTRY_BYTES, MAX_TOTAL_UNCOMPRESSED_BYTES };
