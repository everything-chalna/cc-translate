const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createOAuth, createTokenStore } = require('../oauth');

function fixture({ busy = [], tokens = null, status = 200, response = { access_token: 'access', refresh_token: 'rotated', expires_in: 3600 }, network = false, ...options } = {}) {
  const servers = [], requests = [];
  const store = { value: tokens, read() { return this.value; }, write(v) { this.value = v; }, clear() { this.value = null; } };
  const auth = createOAuth({ store, timeoutMs: 30, requestTimeoutMs: 30,
    createServer() {
      const server = new EventEmitter();
      server.close = () => { server.closed = true; };
      server.closeAllConnections = () => { server.connectionsClosed = true; };
      server.listen = (port, host, cb) => {
        server.port = port; assert.equal(host, '127.0.0.1');
        queueMicrotask(() => busy.includes(port) ? server.emit('error', Object.assign(new Error(), { code: 'EADDRINUSE' })) : cb());
      };
      server.address = () => ({ port: server.port });
      servers.push(server); return server;
    },
    request(url, opts, cb) {
      const req = new EventEmitter();
      req.destroy = () => { req.destroyed = true; };
      req.end = body => {
        requests.push({ url, opts, body: new URLSearchParams(body), req });
        queueMicrotask(() => {
          if (network) { req.emit('error', new Error('secret raw error')); return; }
          if (response === null) return;
          const res = new PassThrough(); res.statusCode = status;
          cb(res); res.end(JSON.stringify(response));
        });
      };
      return req;
    }, ...options });
  function redirect(authorizeUrl, query = {}) {
    const url = new URL(authorizeUrl);
    const params = new URLSearchParams({ state: url.searchParams.get('state'), code: 'code', ...query });
    const res = { writeHead(status) { this.status = status; return this; }, end(body) { this.body = body; } };
    servers.at(-1).emit('request', { method: 'GET', url: '/auth/callback?' + params }, res);
    return res;
  }
  return { auth, store, servers, requests, redirect };
}

test('PKCE code exchange uses matching state, redirect and S256 verifier, closes listener, stores tokens', async () => {
  const f = fixture(); let params;
  await f.auth.login({ openExternal(url) { params = new URL(url).searchParams; f.redirect(url); } });
  const request = f.requests[0];
  assert.equal(params.get('response_type'), 'code');
  assert.equal(params.get('prompt'), 'login');
  assert.equal(params.get('code_challenge_method'), 'S256');
  assert.equal(request.body.get('redirect_uri'), params.get('redirect_uri'));
  assert.equal(crypto.createHash('sha256').update(request.body.get('code_verifier')).digest('base64url'), params.get('code_challenge'));
  assert.equal(request.body.get('grant_type'), 'authorization_code');
  assert.equal(f.store.value.accessToken, 'access');
  assert.ok(f.servers.every(s => s.closed && s.connectionsClosed));
});

for (const [name, query, code] of [
  ['denial', { error: 'access_denied', error_description: '<script>secret</script>' }, 'OAUTH'],
  ['provider error', { error: 'server_error', error_description: 'secret' }, 'OAUTH'],
  ['state mismatch even with provider error', { state: 'wrong', error: 'access_denied' }, 'STATE'],
  ['missing code', { code: '' }, 'OAUTH'],
]) test(name + ' settles and closes without leaking provider details', async () => {
  const f = fixture();
  await assert.rejects(f.auth.login({ openExternal(url) { f.redirect(url, query); } }), error => {
    assert.equal(error.code, code); assert.doesNotMatch(error.message, /secret|script/); return true;
  });
  assert.equal(f.requests.length, 0); assert.ok(f.servers[0].closed);
});

test('browser failure, timeout (closed browser), cancel all clean up and permit retry', async () => {
  for (const kind of ['browser', 'timeout', 'cancel']) {
    const f = fixture();
    await assert.rejects(f.auth.login({ openExternal() {
      if (kind === 'browser') throw new Error('raw');
      if (kind === 'cancel') f.auth.cancel();
    } }), { code: { browser: 'BROWSER', timeout: 'TIMEOUT', cancel: 'CANCELLED' }[kind] });
    assert.ok(f.servers[0].closed && f.servers[0].connectionsClosed);
    await f.auth.login({ openExternal(url) { f.redirect(url); } });
  }
});

test('busy port falls back, both busy report retryable error', async () => {
  const f = fixture({ busy: [1455] });
  await f.auth.login({ openExternal(url) { assert.match(url, /1457/); f.redirect(url); } });
  assert.ok(f.servers.every(s => s.closed));
  const all = fixture({ busy: [1455, 1457] });
  await assert.rejects(all.auth.login({ openExternal() { assert.fail(); } }), { code: 'PORT_BUSY' });
  assert.ok(all.servers.every(s => s.closed));
});

test('token network failure, timeout and malformed success do not save credentials', async () => {
  for (const options of [{ network: true }, { response: null }, { response: {} }]) {
    const f = fixture(options);
    await assert.rejects(f.auth.login({ openExternal(url) { f.redirect(url); } }));
    assert.equal(f.store.value, null); assert.ok(f.servers[0].closed);
  }
});

test('refresh is single flight, rotates tokens; invalid grant clears session, transient failures preserve it', async () => {
  const tokens = { accessToken: 'old', refreshToken: 'refresh', expiresAt: 1 };
  const f = fixture({ tokens });
  assert.deepEqual(await Promise.all([f.auth.getToken(), f.auth.getToken()]), ['access', 'access']);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].body.get('grant_type'), 'refresh_token');
  assert.equal(f.store.value.refreshToken, 'rotated');
  const invalid = fixture({ tokens, status: 400, response: { error: 'invalid_grant' } });
  await assert.rejects(invalid.auth.getToken(), { code: 'AUTH_REQUIRED' });
  assert.equal(await invalid.auth.getToken(), null); assert.equal(invalid.store.value, null);
  const offline = fixture({ tokens, network: true });
  await assert.rejects(offline.auth.getToken(), { code: 'NETWORK' });
  assert.deepEqual(offline.store.value, tokens);
});

test('logout during refresh cannot restore tokens; cancellation during exchange destroys request', async () => {
  const f = fixture({ tokens: { accessToken: 'old', refreshToken: 'refresh', expiresAt: 1 } });
  const pending = f.auth.getToken(); f.auth.logout();
  await assert.rejects(pending, { code: 'AUTH_REQUIRED' });
  assert.equal(f.store.value, null);
  const login = fixture({ response: null });
  const attempt = login.auth.login({ openExternal(url) { login.redirect(url); } });
  await new Promise(setImmediate);
  login.auth.cancel(); await assert.rejects(attempt, { code: 'CANCELLED' });
  assert.ok(login.requests[0].req.destroyed);
});

test('encrypted store round trips, clears, refuses unavailable encryption', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-auth-test-'));
  try {
    let available = true;
    const key = crypto.randomBytes(32);
    const safeStorage = { isEncryptionAvailable: () => available,
      encryptString(text) { const cipher = crypto.createCipheriv('aes-256-cbc', key, Buffer.alloc(16)); return Buffer.concat([cipher.update(text), cipher.final()]); },
      decryptString(bytes) { const cipher = crypto.createDecipheriv('aes-256-cbc', key, Buffer.alloc(16)); return Buffer.concat([cipher.update(bytes), cipher.final()]).toString(); } };
    const store = createTokenStore({ directory, safeStorage });
    store.write({ accessToken: 'secret' });
    assert.equal(fs.readFileSync(path.join(directory, 'openai-auth.enc')).includes(Buffer.from('secret')), false);
    assert.deepEqual(store.read(), { accessToken: 'secret' });
    assert.equal(fs.statSync(path.join(directory, 'openai-auth.enc')).mode & 0o777, 0o600);
    available = false; assert.throws(() => store.write({}), { code: 'STORAGE' });
    store.clear(); assert.equal(store.read(), null);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('real loopback cancellation releases its listening port', async t => {
  const http = require('node:http');
  let server;
  let bindError;
  const auth2 = createOAuth({ ports: [0], timeoutMs: 100,
    createServer() {
      server = http.createServer();
      server.once('error', err => { bindError = err; });
      return server;
    }, store: { read: () => null, clear() {}, write() {} } });
  try {
    await assert.rejects(auth2.login({ openExternal() { auth2.cancel(); } }), { code: 'CANCELLED' });
    await new Promise(setImmediate);
    assert.equal(server.listening, false);
  } catch (err) {
    if (bindError?.code === 'EPERM' || bindError?.code === 'EACCES') { t.skip(`Loopback binding unavailable: ${bindError.code}`); return; }
    throw err;
  }
});

const idToken = claims => 'header.' + Buffer.from(JSON.stringify(claims)).toString('base64url') + '.signature';
test('account metadata is persisted from ID claims and retained on refresh without an ID token', async () => {
  const f = fixture({ response: { access_token: 'new', refresh_token: 'refresh', expires_in: 3600,
    id_token: idToken({ email: 'owner@example.com', 'https://api.openai.com/auth': { chatgpt_account_id: 'account', chatgpt_plan_type: 'pro' } }) } });
  await f.auth.login({ openExternal(url) { f.redirect(url); } });
  assert.deepEqual(f.auth.metadata(), { email: 'owner@example.com', planType: 'pro' });
  assert.equal(f.store.value.email, 'owner@example.com');
  assert.equal(f.store.value.planType, 'pro');
  const refreshed = fixture({ tokens: { ...f.store.value, expiresAt: 1 } });
  await refreshed.auth.getToken();
  assert.deepEqual(refreshed.auth.metadata(), f.auth.metadata());
});

test('explicit login clears old credentials before opening browser, including on failure', async () => {
  const f = fixture({ tokens: { accessToken: 'old', expiresAt: Date.now() + 3600000, email: 'old@example.com', planType: 'pro' } });
  assert.equal(await f.auth.getToken(), 'old');
  await assert.rejects(f.auth.login({ async openExternal() {
    assert.equal(f.store.value, null);
    assert.equal(await f.auth.getToken(), null);
    throw Error('browser unavailable');
  } }), { code: 'BROWSER' });
  assert.equal(f.store.value, null);
  assert.equal(f.auth.metadata().email, undefined);
});
