'use strict';

// Deterministically derives a session-signing key from a PostgreSQL connection URL.
// The URL never leaves this process and is never logged or written to disk.
// Prefer an explicitly configured SESSION_SECRET; this is a safe fallback for
// PostgreSQL-backed deployments that otherwise regenerate a random key per boot.
const crypto = require('node:crypto');

function derivePostgresSessionSecret(connectionString) {
  const raw = String(connectionString || '').trim();
  if (raw.length < 32) return '';
  let parsed;
  try { parsed = new URL(raw); } catch (_) { return ''; }
  if (!['postgres:', 'postgresql:'].includes(String(parsed.protocol || '').toLowerCase())) return '';
  if (!parsed.hostname || !parsed.pathname || parsed.pathname === '/') return '';
  return crypto.createHmac('sha512', raw)
    .update('SadaIraq|session-signing|postgres|v1', 'utf8')
    .digest('base64url');
}

module.exports = { derivePostgresSessionSecret };
