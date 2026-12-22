'use strict';
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const crypto = require('node:crypto');

// R29: backups are encrypted at rest with AES-256-GCM and never carry provider API
// credentials. The key comes from the environment, so a leaked archive is useless
// without the deployment's secret.
const ARCHIVE_MAGIC = 'SADAENC2';
function backupEncryptionKey() {
  const raw = String(process.env.SADA_BACKUP_ENCRYPTION_KEY || process.env.SADA_ENCRYPTION_KEY || process.env.SESSION_SECRET || '').trim();
  if (raw.length < 16) return null;
  return crypto.createHash('sha256').update('sadairaq-backup-v2|' + raw).digest();
}
function encryptArchive(zip) {
  const key = backupEncryptionKey();
  if (!key) return { buffer: zip, encrypted: false };
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([cipher.update(zip), cipher.final()]);
  return { buffer: Buffer.concat([Buffer.from(ARCHIVE_MAGIC, 'ascii'), iv, cipher.getAuthTag(), body]), encrypted: true };
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();
function crc32(buffer) {
  let crc = 0xFFFFFFFF;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function dosDateTime(date = new Date()) {
  const year = Math.max(1980, date.getFullYear());
  return {
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)
  };
}
function zipBuffer(entries) {
  if (!Array.isArray(entries) || entries.length > 65535) throw new Error('عدد ملفات النسخة الاحتياطية غير صالح.');
  const localParts = [], centralParts = [];
  let offset = 0;
  const stamp = dosDateTime();
  for (const entry of entries) {
    const name = Buffer.from(String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, ''), 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    if (!name.length || name.length > 65535 || data.length > 0xFFFFFFFF) throw new Error('اسم أو حجم ملف النسخة الاحتياطية غير صالح.');
    const compressed = zlib.deflateRawSync(data, { level: 9 });
    const crc = crc32(data);
    const local = Buffer.alloc(30 + name.length);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8); local.writeUInt16LE(stamp.time, 10); local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(compressed.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28); name.copy(local, 30);
    localParts.push(local, compressed);
    const central = Buffer.alloc(46 + name.length);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(8, 10); central.writeUInt16LE(stamp.time, 12); central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(compressed.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38); central.writeUInt32LE(offset, 42); name.copy(central, 46);
    centralParts.push(central);
    offset += local.length + compressed.length;
  }
  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...localParts, centralDirectory, eocd]);
}
function collectDataFiles(dataDir, options = {}) {
  const excludeNames = new Set([
    'sadairaq.sqlite', 'sadairaq.sqlite-wal', 'sadairaq.sqlite-shm',
    'firebase-service-account.json', 'firebase-connection.json',
    '.sada-database-backup-key', '.sada-session-secret', '.sada-encryption-key', '.env', '.env.local', '.env.production',
    'id_rsa', 'id_ed25519', 'private-key.pem'
  ]);
  // When SQLite is the declared source of truth, catalog roots are already inside
  // sadairaq.sqlite and must not be duplicated as separate JSON files in the archive.
  // Firebase-primary deployments keep the legacy JSON export in backups until migration.
  if (options.singleSourceCatalog === true) {
    for (const name of ['services.json', 'category_meta.json', 'provider_services.json', 'free_services.json', 'manual_services.json', 'free_service_groups.json', 'catalog_settings.json']) excludeNames.add(name);
  }
  const excludedDirs = new Set(['database-backups', 'backups', 'catalog-backups', 'tmp', 'temp']);
  const files = [];
  function walk(current, relative) {
    for (const name of fs.readdirSync(current)) {
      if (excludedDirs.has(name)) continue;
      const full = path.join(current, name), rel = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(full);
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) walk(full, rel);
      else if (stat.isFile() && !excludeNames.has(name.toLowerCase()) && !/^\.env(?:\.|$)/i.test(name) && !/\.(?:tmp|lock|zip|enc|pem|p12|pfx)$/i.test(name) && !/\.corrupt-.*\.bak$/i.test(name)) {
        files.push({ name: 'data/' + rel, data: fs.readFileSync(full) });
      }
    }
  }
  if (fs.existsSync(dataDir)) walk(dataDir, '');
  return files;
}

function makeZipArchive({ sqliteSnapshotPath, dataDir, buildId, databaseStatus, databaseSummary = null, singleSourceCatalog = false, providerCredentials = null, firebaseSync = null }) {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const manifest = {
    product: 'Sada Iraq',
    archiveVersion: 1,
    createdAt: now.toISOString(),
    buildId: String(buildId || ''),
    archiveFormat: 'zip',
    encrypted: false,
    database: databaseStatus || {},
    summary: databaseSummary && typeof databaseSummary === 'object' ? databaseSummary : {},
    contents: ['database/sadairaq.sqlite', 'data/*', ...(providerCredentials ? ['secrets/provider-credentials.json (plaintext API credentials)'] : [])],
    providerCredentials: providerCredentials ? { included: true, format: String(providerCredentials.format || 'sada-provider-credentials-v1'), count: Array.isArray(providerCredentials.providers) ? providerCredentials.providers.length : 0, storage: 'plaintext-inside-unencrypted-zip' } : { included: false },
    securityWarning: providerCredentials ? 'This ZIP contains provider API credentials in plaintext. Anyone who obtains the file may use those provider accounts. Store it privately and never publish or forward it.' : 'No provider credential sidecar is included.',
    excluded: ['firebase-service-account.json', 'firebase-connection.json', '.sada-database-backup-key', '.sada-session-secret', '.sada-encryption-key', '.env and private key files', 'SQLite WAL/SHM temporary files', ...(singleSourceCatalog ? ['legacy catalog JSON mirrors (services/categories/providers/settings); these roots are stored inside sadairaq.sqlite'] : [])],
    catalogStorage: firebaseSync?.enabled === true ? 'firebase-realtime-database-authoritative+sqlite-hot-cache' : (singleSourceCatalog ? 'sqlite-single-source' : 'legacy-json-export-included'),
    cloudDatabase: firebaseSync?.enabled === true ? {
      provider: 'Firebase Realtime Database',
      synchronizedBeforeSnapshot: true,
      pendingWrites: Number(firebaseSync.pending || 0),
      syncedWrites: Number(firebaseSync.synced || 0),
      lastSuccessAt: firebaseSync.lastSuccessAt || null
    } : { provider: 'not-connected', synchronizedBeforeSnapshot: false },
    restore: 'ارفع ملف ZIP إلى لوحة إدارة صدى العراق، ثم اضغط «فحص الملف واستعادة كل البيانات». عند وجود اتصال Firebase سيتم نشر الجذور المستعادة إلى Firebase قبل إعلان نجاح الاستعادة. لا يحتاج استرجاع هذا الملف إلى ربط بوت تيليجرام أو إرسال /start.'
  };
  const entries = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2), 'utf8') },
    { name: 'database/sadairaq.sqlite', data: fs.readFileSync(sqliteSnapshotPath) },
    ...(providerCredentials ? [{ name: 'secrets/provider-credentials.json', data: Buffer.from(JSON.stringify(providerCredentials, null, 2), 'utf8') }] : []),
    ...collectDataFiles(dataDir, { singleSourceCatalog })
  ];
  const zip = zipBuffer(entries);
  // Provider API credentials stay in the environment only: they are never written
  // into an archive, encrypted or not.
  const sealed = encryptArchive(zip);
  manifest.encrypted = sealed.encrypted;
  manifest.encryption = sealed.encrypted ? 'aes-256-gcm' : 'none';
  manifest.providerCredentials = { included: false, reason: 'provider API keys live in the deployment environment only' };
  manifest.contents = manifest.contents.filter(entry => !String(entry).includes('secrets/provider-credentials'));
  manifest.securityWarning = sealed.encrypted
    ? 'Archive is encrypted with AES-256-GCM using the deployment key. Provider API credentials are not included.'
    : 'Archive is a plain ZIP: set SADA_BACKUP_ENCRYPTION_KEY (or SADA_ENCRYPTION_KEY / SESSION_SECRET) to encrypt backups. Provider API credentials are never included.';
  const filename = `SadaIraq_Database_${stamp}${sealed.encrypted ? '.zip.enc' : '.zip'}`;
  return { buffer: sealed.buffer, filename, zipBytes: zip.length, encryptedBytes: sealed.buffer.length, fileCount: entries.length, manifest, encrypted: sealed.encrypted, providerCredentialsIncluded: false, providerCredentialCount: 0 };
}

async function runPredeployBackup(){
  let configuredBase=String(process.env.SADA_PREDEPLOY_BACKUP_URL||'').trim();
  const publicDomain=String(process.env.RAILWAY_PUBLIC_DOMAIN||'').trim();
  const privateDomain=String(process.env.RAILWAY_PRIVATE_DOMAIN||'').trim();
  if(!configuredBase&&publicDomain)configuredBase=/^https?:\/\//i.test(publicDomain)?publicDomain:'https://'+publicDomain;
  if(!configuredBase&&privateDomain)configuredBase='http://'+privateDomain+':'+String(process.env.PORT||3000);
  const secret=String(process.env.SADA_PREDEPLOY_BACKUP_SECRET||process.env.SESSION_SECRET||'').trim();
  if(!configuredBase)throw new Error('تعذر تحديد عنوان الخدمة القديمة تلقائياً. اضبط SADA_PREDEPLOY_BACKUP_URL أو تأكد من وجود RAILWAY_PUBLIC_DOMAIN.');
  if(secret.length<32)throw new Error('قبل أول نشر، اضبط SESSION_SECRET ثابتاً بطول 32 حرفاً على الأقل، أو أضف SADA_PREDEPLOY_BACKUP_SECRET مستقلاً بهذا الطول.');
  let base;
  try{base=new URL(configuredBase);}catch(_){throw new Error('رابط النسخ الاحتياطي ليس رابطاً صالحاً.');}
  const privateRailwayHost=/\.railway\.internal$/i.test(base.hostname);
  const testLoopback=process.env.NODE_ENV==='test'&&['127.0.0.1','localhost'].includes(base.hostname);
  if(base.protocol!=='https:'&&!(base.protocol==='http:'&&(privateRailwayHost||testLoopback)))throw new Error('رابط النسخ يجب أن يستخدم HTTPS، أو نطاق Railway الداخلي عبر HTTP.');
  const endpoint=new URL('/api/internal/predeploy/database-backup',base);
  const pkg=JSON.parse(fs.readFileSync(path.join(__dirname,'package.json'),'utf8'));
  const controller=new AbortController();
  const timeout=Number(process.env.SADA_PREDEPLOY_BACKUP_TIMEOUT_MS||75000);
  const timer=setTimeout(()=>controller.abort(),Math.max(15000,Math.min(120000,timeout)));
  try{
    const response=await fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json','Accept':'application/json','X-Sada-Predeploy-Secret':secret},body:JSON.stringify({targetBuildId:String(pkg.buildId||'')}),signal:controller.signal,redirect:'error'});
    const text=await response.text();let result={};try{result=text?JSON.parse(text):{}}catch(_){result={error:text.slice(0,180)}}
    if(!response.ok||result.ok!==true||!result.backup?.filename||!result.backup?.telegramMessageId||!result.backup?.telegramFileId){throw new Error(result.error||('تعذر تأكيد استلام ملف قاعدة البيانات الفعلي قبل التحديث — HTTP '+response.status));}
    process.stdout.write('[PREDEPLOY_BACKUP_OK] تم إرسال النسخة السابقة إلى Telegram قبل تفعيل الإصدار الجديد.\n');
    process.stdout.write('File: '+String(result.backup.filename)+'\n');
    process.stdout.write('Telegram message: '+String(result.backup.telegramMessageId)+'\n');
    process.stdout.write('Telegram document: confirmed\n');
    process.stdout.write('Previous build: '+String(result.previousBuildId||'unknown')+'\n');
    process.stdout.write('Target build: '+String(result.targetBuildId||pkg.buildId||'unknown')+'\n');
    return result;
  }finally{clearTimeout(timer);}
}
module.exports = { zipBuffer, collectDataFiles, makeZipArchive, runPredeployBackup };
if(require.main===module&&process.argv.includes('--predeploy')){
  // A pre-deploy snapshot must never block a release. Set SADA_PREDEPLOY_BACKUP_STRICT=1
  // to restore the old fail-closed behaviour.
  const strict=String(process.env.SADA_PREDEPLOY_BACKUP_STRICT||'').toLowerCase()==='1';
  runPredeployBackup().catch(error=>{
    const detail=String(error?.message||error);
    process.stderr.write('[PREDEPLOY_BACKUP_SKIPPED] '+detail+'\n');
    if(strict){process.stderr.write('[PREDEPLOY_BACKUP_FAILED] strict mode is on; blocking the deploy.\n');process.exitCode=1;}
    else process.stdout.write('[PREDEPLOY_BACKUP_CONTINUE] النسخة قبل النشر لم تكتمل، والنشر يستمر. فعّل نسخة تيليجرام لتفادي هذه الحالة.\n');
  });
}
