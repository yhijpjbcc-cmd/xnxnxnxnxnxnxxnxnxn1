'use strict';

// End-to-end smoke test for standalone SQLite startup and database-independent
// public endpoints. All runtime data is written to an isolated temporary folder.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const vm = require('node:vm');

const root = __dirname;
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sada-runtime-selftest-'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function reservePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const port = probe.address().port;
      probe.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const body = await response.json().catch(() => ({}));
  return { response, body };
}

(async () => {
  let child;
  const logLines = [];
  try {
    const port = await reservePort();
    const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), SADA_DATA_DIR: tempDir, SADA_FIREBASE_SYNC_REQUIRED: 'false', SADA_DB_READY_TIMEOUT_MS: '3000' };
    for (const key of [
      'DATABASE_URL', 'SADA_DATABASE_URL', 'FIREBASE_DATABASE_URL', 'SADA_FIREBASE_DATABASE_URL',
      'FIREBASE_SERVICE_ACCOUNT_JSON', 'GOOGLE_SERVICE_ACCOUNT_JSON', 'FIREBASE_SERVICE_ACCOUNT_BASE64',
      'FIREBASE_SERVICE_ACCOUNT_FILE', 'GOOGLE_APPLICATION_CREDENTIALS', 'SADA_NETLIFY_FUNCTION'
    ]) delete env[key];

    child = spawn(process.execPath, ['server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => logLines.push(String(chunk).slice(0, 2000)));
    child.stderr.on('data', chunk => logLines.push(String(chunk).slice(0, 2000)));

    const base = `http://127.0.0.1:${port}`;
    let health = null;
    let lastError = null;
    const deadline = Date.now() + 25000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) throw new Error(`server exited early (${child.exitCode})`);
      try {
        const result = await fetchJson(`${base}/healthz`, { signal: AbortSignal.timeout(2500) });
        health = result;
        if (result.response.status === 200 && result.body.databaseReady && result.body.catalogReady) break;
      } catch (error) { lastError = error; }
      await wait(200);
    }
    assert.ok(health && health.response.status === 200, `standalone server should become healthy; last error: ${lastError?.message || 'not ready'}\n${logLines.join('\n').slice(-7000)}`);
    assert.equal(health.body.databaseMode, 'sqlite-volume-primary', 'active storage status should reflect the persistent test directory');
    assert.equal(health.body.storageMode, 'sqlite-volume-primary', 'test data directory should be identified as persistent storage');
    assert.match(String(health.body.storageWarning || ''), /SQLite/);
    assert.equal(health.body.localDatabase?.engine, 'sqlite');

    const home = await fetch(`${base}/`, { signal: AbortSignal.timeout(5000) });
    assert.equal(home.status, 200, 'the main HTML shell should load after server startup');
    const homeHtml = await home.text();
    assert.match(homeHtml, /SADA-4\.3-R29\.1-FLAT-20261225-02/, 'served HTML must match the tested release build');
    const shellManifest = JSON.parse(fs.readFileSync(path.join(root, 'shell-manifest.json'), 'utf8'));
    for (const asset of [shellManifest.cssFile, shellManifest.runtimeFile]) {
      const response = await fetch(`${base}/assets/${asset}`, { signal: AbortSignal.timeout(10000) });
      assert.equal(response.status, 200, `deferred browser asset ${asset} should be served successfully`);
      const bytes = await response.arrayBuffer();
      assert.ok(bytes.byteLength > 1000, `deferred browser asset ${asset} should not be empty`);
    }

    const config = await fetchJson(`${base}/api/config`, { signal: AbortSignal.timeout(3000) });
    assert.equal(config.response.status, 200, '/api/config should be served in standalone mode');
    assert.equal(config.body.storageMode, 'sqlite-volume-primary');
    assert.equal(config.body.databaseMode, 'sqlite-volume-primary', 'configuration must report the active SQLite storage mode');

    const captcha = await fetchJson(`${base}/api/auth/captcha`, { signal: AbortSignal.timeout(3000) });
    assert.equal(captcha.response.status, 200, 'human verification must not depend on cloud database readiness');
    assert.equal(captcha.body.ok, true);
    assert.match(String(captcha.body.question || ''), /^\d+ \+ \d+ = ؟$/);
    assert.ok(String(captcha.body.captchaId || '').length > 20);

    const invalidLogin = await fetchJson(`${base}/api/auth`, {
      method: 'POST',
      signal: AbortSignal.timeout(3000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'selftest-user-not-found', password: 'wrong', captchaId: captcha.body.captchaId, captchaAnswer: '0' })
    });
    assert.equal(invalidLogin.response.status, 422, 'login should reach captcha validation instead of waiting for DB');
    assert.notEqual(invalidLogin.body.code, 'db_warming');

    const html = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
    assert.match(html, /Promise\.race\(\[cleanupPromise,new Promise\(resolve=>setTimeout\(\(\)=>resolve\(false\),650\)\)\]\)/, 'legacy browser cleanup must have a timeout');
    assert.match(html, /new AbortController\(\).*?11000/s, 'runtime bundle fetch must have a bounded timeout');
    assert.match(html, /setTimeout\(\(\)=>\{if\(!settled\)go\(null\)\},12500\)/, 'runtime loader must show its fallback instead of a permanent splash');
    const runtimeSource = fs.readFileSync(path.join(root, shellManifest.runtimeFile), 'utf8');
    assert.match(runtimeSource, /async function fetchBounded\(/, 'login network requests must have a hard timeout');
    assert.match(runtimeSource, /withTimeout\(captchaFetch\(/, 'CAPTCHA fetch must be bounded even without AbortController');
    assert.match(runtimeSource, /fetchBounded\('\/api\/auth'/, 'username/password login must use bounded fetch');
    assert.match(runtimeSource, /fetchBounded\('\/api\/auth\/google'/, 'Google login must use bounded fetch');
    assert.doesNotMatch(runtimeSource, /catch\(e\)\{showCaptchaErr\('login',[^}]*await refreshMathCaptcha\('login'\)/, 'login button must restore without awaiting CAPTCHA refresh');
    assert.doesNotMatch(runtimeSource, /catch\(e\)\{showCaptchaErr\('register',[^}]*await refreshMathCaptcha\('register'\)/, 'register button must restore without awaiting CAPTCHA refresh');
    assert.equal(fs.statSync(path.join(root, shellManifest.runtimeFile)).size, shellManifest.runtimeBytes, 'runtime manifest byte size must match bundled file');

    // Exercise the exact timeout helpers extracted from the shipped browser bundle.
    const helperStart = runtimeSource.indexOf('function withTimeout(');
    const helperEnd = runtimeSource.indexOf('function handleSession(', helperStart);
    assert.ok(helperStart >= 0 && helperEnd > helperStart, 'timeout helpers should be present in the shipped runtime');
    const sandbox = {
      window: { fetch: globalThis.fetch.bind(globalThis), __SADA_NATIVE_FETCH__: null },
      AbortController, Promise, setTimeout, clearTimeout
    };
    vm.runInNewContext(runtimeSource.slice(helperStart, helperEnd) + '\nglobalThis.__helpers = { withTimeout, fetchBounded };', sandbox);
    let aborted = false;
    sandbox.window.__SADA_NATIVE_FETCH__ = (_url, options) => new Promise(() => {
      options?.signal?.addEventListener('abort', () => { aborted = true; }, { once: true });
    });
    await assert.rejects(sandbox.__helpers.fetchBounded('/api/auth', {}, 35), /انتهت مهلة الاتصال بالخادم/);
    assert.equal(aborted, true, 'timed-out auth fetch should abort the underlying request where supported');
    let timeoutCallbackCalled = false;
    await assert.rejects(
      sandbox.__helpers.withTimeout(new Promise(() => {}), 25, 'captcha timeout test', () => { timeoutCallbackCalled = true; }),
      /captcha timeout test/
    );
    assert.equal(timeoutCallbackCalled, true, 'CAPTCHA timeout must fire even when its fetch never settles');
    sandbox.window.__SADA_NATIVE_FETCH__ = async () => ({ ok: true, marker: 'ok' });
    const boundedSuccess = await sandbox.__helpers.fetchBounded('/api/auth', {}, 100);
    assert.equal(boundedSuccess.marker, 'ok', 'successful bounded requests should pass through unchanged');

    console.log('PASS: standalone startup, /healthz, /api/config, database-independent CAPTCHA, real timeout-helper tests, static assets and bounded browser boot.');
  } finally {
    if (child && child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise(resolve => child.once('exit', resolve)),
        wait(5000)
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
})().catch(error => {
  console.error('FAIL: standalone runtime selftest:', error.stack || error.message || error);
  process.exitCode = 1;
});
