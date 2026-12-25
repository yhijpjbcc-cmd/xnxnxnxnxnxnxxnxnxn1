'use strict';

// Self-contained test for the built-in SQLite store. It creates only temporary
// files and never opens or modifies the production database.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createLocalRtdb } = require('./local-rtdb');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sada-sqlite-selftest-'));
const databasePath = path.join(tempDir, 'database', 'sadairaq.sqlite');
const backupPath = path.join(tempDir, 'backup', 'sadairaq.sqlite');
let db;

try {
  db = createLocalRtdb({ filename: databasePath });
  assert.equal(db.status().ready, true, 'SQLite should open and initialise automatically');
  assert.equal(db.hasData(), false, 'new temporary SQLite database should begin empty');

  db.set('users/test-user', { username: 'test-user', balance: 12.5, role: 'user' });
  assert.deepEqual(db.get('users/test-user'), { username: 'test-user', balance: 12.5, role: 'user' });

  db.patch('users/test-user', { balance: 20, displayName: 'Test' });
  assert.deepEqual(db.get('users/test-user'), { username: 'test-user', balance: 20, role: 'user', displayName: 'Test' });

  db.set('services/service-1', { id: 'service-1', name: 'Test service', price: 1.25, active: true });
  const rows = db.readCollectionRecords('services', ['name', 'price', 'active']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]._key, 'service-1');
  assert.equal(rows[0].name, 'Test service');
  assert.equal(rows[0].price, 1.25);
  assert.equal(rows[0].active, true);

  const before = db.status();
  assert.ok(before.nodeCount > 0);
  db.backupTo(backupPath);
  db.close();
  db = null;

  const reopened = createLocalRtdb({ filename: databasePath });
  try {
    assert.equal(reopened.get('users/test-user').balance, 20, 'data should survive closing and reopening');
    assert.equal(reopened.get('services/service-1').name, 'Test service');
    assert.equal(reopened.status().ready, true);
  } finally {
    reopened.close();
  }

  const backup = createLocalRtdb({ filename: backupPath });
  try {
    assert.equal(backup.get('users/test-user').balance, 20, 'VACUUM INTO backup should be readable');
  } finally {
    backup.close();
  }

  console.log('PASS: built-in SQLite init, CRUD, indexed collection read, reopen persistence and backup.');
} finally {
  try { db?.close(); } catch {}
  try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
}
