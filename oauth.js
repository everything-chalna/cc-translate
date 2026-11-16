const https = require('https');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// Existing Codex client/redirects retained; registration is controlled by OpenAI.
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const TOKEN_URL = 'https://auth.openai.com/oauth/token';
const AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
function authError(code, message) { return Object.assign(new Error(message), { code }); }
const reLogin = () => authError('AUTH_REQUIRED', 'Your ChatGPT session has expired. Sign in again in Settings.');

function createTokenStore({ safeStorage, directory }) {
  const file = path.join(directory, 'openai-auth.enc');
  const available = () => {
    if (!safeStorage.isEncryptionAvailable()) throw authError('STORAGE', 'Secure storage is unavailable. Unlock your Mac keychain and try again.');
  };
  return {
    read() {
      if (!fs.existsSync(file)) return null;
      available();
      try { return JSON.parse(safeStorage.decryptString(fs.readFileSync(file))); }
      catch { throw authError('STORAGE', 'Saved sign-in could not be opened. Sign out, then sign in again.'); }
    },
    write(value) {
      available();
      fs.mkdirSync(directory, { recursive: true });
      const temp = file + '.tmp';
      try {
        fs.writeFileSync(temp, safeStorage.encryptString(JSON.stringify(value)), { mode: 0o600 });
        fs.renameSync(temp, file);
      } catch { throw authError('STORAGE', 'Could not save sign-in securely. Check disk access and try again.'); }
      finally { fs.rmSync(temp, { force: true }); }
    },
    clear() {
      try { fs.rmSync(file, { force: true }); }
      catch { throw authError('STORAGE', 'Could not remove saved sign-in. Check disk access and retry.'); }
    },
  };
}

function createOAuth({ request = https.request, createServer = http.createServer, store,
  timeoutMs = 300000, requestTimeoutMs = 30000, ports = [1455, 1457] } = {}) {
  let cached, refreshPending, loginPending, loginController, generation = 0;
  function logout() {
    generation++;
    loginController?.abort();
    cached = null;
    store?.clear();
  }
  function tokenRequest(params, signal) {
    return new Promise((resolve, reject) => {
      let req;
      const body = new URLSearchParams({ ...params, client_id: CLIENT_ID }).toString();
      const finish = (error, value) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(value);
      };
      const abort = () => { finish(authError('CANCELLED', 'Sign-in cancelled. Try again when ready.')); req?.destroy(); };
      const timer = setTimeout(() => {
        finish(authError('NETWORK', 'ChatGPT took too long to respond. Check your connection and retry.'));
        req?.destroy();
      }, requestTimeoutMs);
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      try {
        req = request(TOKEN_URL, { method: 'POST', headers: {
          'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(body),
        } }, res => {
          let data = '';
          res.setEncoding('utf8');
          res.on('error', () => finish(authError('NETWORK', 'Connection interrupted. Check your connection and retry.')));
          res.on('aborted', () => finish(authError('NETWORK', 'Connection interrupted. Check your connection and retry.')));
          res.on('data', chunk => { data += chunk; });
          res.on('end', () => {
            let result;
            try { result = JSON.parse(data); } catch { /* handled below */ }
            if (res.statusCode !== 200) {
              const code = typeof result?.error === 'string' ? result.error : result?.error?.code;
              if (params.grant_type === 'refresh_token' &&
                (res.statusCode === 401 || ['invalid_grant', 'invalid_token', 'refresh_token_expired', 'refresh_token_reused', 'refresh_token_invalidated'].includes(code))) {
                finish(reLogin());
              } else finish(authError('OAUTH', 'ChatGPT could not complete sign-in. Please retry.'));
              return;
            }
            if (!result || typeof result.access_token !== 'string' || !result.access_token) {
              finish(authError('OAUTH', 'ChatGPT returned an incomplete sign-in response. Please retry.')); return;
            }
            finish(null, result);
          });
        });
        req.on('error', () => finish(authError('NETWORK', 'Could not reach ChatGPT. Check your internet connection and retry.')));
        req.end(body);
      } catch { finish(authError('NETWORK', 'Could not reach ChatGPT. Check your internet connection and retry.')); }
    });
  }
  function normalize(tokens, previous = {}) {
    let claims = {}, exp;
    try { claims = JSON.parse(Buffer.from(tokens.id_token.split('.')[1], 'base64url')); } catch {}
    try { exp = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url')).exp; } catch {}
    return { accessToken: tokens.access_token, refreshToken: tokens.refresh_token || previous.refreshToken,
      accountId: claims['https://api.openai.com/auth']?.chatgpt_account_id || previous.accountId,
      email: claims.email || previous.email,
      planType: claims['https://api.openai.com/auth']?.chatgpt_plan_type || previous.planType,
      expiresAt: tokens.expires_in > 0 ? Date.now() + tokens.expires_in * 1000 : exp ? exp * 1000 : Date.now() + 3600000 };
  }
  async function getToken(force = false) {
    if (cached === undefined) cached = store?.read() || null;
    if (!cached?.accessToken) return null;
    if (!force && cached.expiresAt > Date.now() + 300000) return cached.accessToken;
    if (!cached.refreshToken) { logout(); throw reLogin(); }
    if (!refreshPending) {
      const version = generation, previous = cached;
      refreshPending = (async () => {
        try {
          const tokens = await tokenRequest({ grant_type: 'refresh_token', refresh_token: previous.refreshToken });
          if (version !== generation) throw reLogin();
          const next = normalize(tokens, previous);
          store.write(next);
          cached = next;
        } catch (error) {
          if (error.code === 'AUTH_REQUIRED' && version === generation) logout();
          throw error;
        }
      })().finally(() => { refreshPending = null; });
    }
    await refreshPending;
    return cached?.accessToken || null;
  }
  async function bind(signal) {
    for (const port of ports) {
      if (signal.aborted) throw authError('CANCELLED', 'Sign-in cancelled. Please retry.');
      const server = createServer();
      try {
        await new Promise((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, '127.0.0.1', resolve);
        });
        server.removeAllListeners('error');
        return { server, port: server.address().port };
      } catch (error) {
        server.close();
        if (error.code !== 'EADDRINUSE') throw authError('LOOPBACK', 'Could not start local sign-in. Check local network permissions and retry.');
      }
    }
    throw authError('PORT_BUSY', 'Sign-in ports are busy. Close other sign-in attempts and retry.');
  }
  async function runLogin(openExternal, signal) {
    const version = ++generation;
    const { server, port } = await bind(signal);
    // Keep the existing registered localhost redirect; listen only on IPv4 loopback.
    const redirectUri = `http://localhost:${port}/auth/callback`;
    const verifier = crypto.randomBytes(64).toString('base64url');
    const state = crypto.randomBytes(32).toString('base64url');
    const params = new URLSearchParams({ response_type: 'code', client_id: CLIENT_ID,
      redirect_uri: redirectUri, scope: 'openid profile email offline_access api.connectors.read api.connectors.invoke',
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
      prompt: 'login', id_token_add_organizations: 'true', codex_cli_simplified_flow: 'true', state, originator: 'codex_cli_rs' });
    let timer, abort;
    try {
      const code = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (err, value) => { if (settled) return; settled = true; err ? reject(err) : resolve(value); };
        abort = () => finish(authError('CANCELLED', 'Sign-in cancelled. Try again when ready.'));
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) { abort(); return; }
        timer = setTimeout(() => finish(authError('TIMEOUT', 'Sign-in timed out. If you closed the browser, choose Sign in to try again.')), timeoutMs);
        server.on('error', () => finish(authError('LOOPBACK', 'Local sign-in was interrupted. Please retry.')));
        server.on('request', (req, res) => {
          let url;
          try { url = new URL(req.url, redirectUri); }
          catch { res.writeHead(400).end(); return; }
          if (url.pathname !== '/auth/callback' || req.method !== 'GET') { res.writeHead(404).end(); return; }
          if (settled) { res.writeHead(409).end(); return; }
          let error;
          if (url.searchParams.getAll('state').length !== 1 || url.searchParams.get('state') !== state) {
            error = authError('STATE', 'Sign-in could not be verified. Please start a new sign-in.');
          } else if (url.searchParams.has('error')) {
            // Never display untrusted error_description (may contain sensitive text/HTML).
            error = authError('OAUTH', url.searchParams.get('error') === 'access_denied'
              ? 'Sign-in was cancelled or denied. Please try again.' : 'ChatGPT could not complete sign-in. Please retry.');
          } else if (url.searchParams.getAll('code').length !== 1 || !url.searchParams.get('code')) {
            error = authError('OAUTH', 'Sign-in returned no authorization code. Please retry.');
          }
          res.writeHead(error ? 400 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(error ? '<p>Sign-in failed. Return to CC Translate and retry.</p>' : '<p>Finishing sign-in. Return to CC Translate to check the result.</p>');
          finish(error, url.searchParams.get('code'));
        });
        Promise.resolve().then(() => openExternal(`${AUTHORIZE_URL}?${params}`)).catch(() =>
          finish(authError('BROWSER', 'Could not open your browser. Check your default browser and retry.')));
      });
      clearTimeout(timer);
      server.close();
      server.closeAllConnections?.();
      const tokens = await tokenRequest({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri }, signal);
      if (signal.aborted || version !== generation) throw authError('CANCELLED', 'Sign-in cancelled. Please retry.');
      const next = normalize(tokens);
      store.write(next);
      cached = next;
      return { accountId: next.accountId };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      server.close();
      server.closeAllConnections?.();
    }
  }
  async function login({ openExternal }) {
    if (!loginPending) {
      logout();
      loginController = new AbortController();
      loginPending = runLogin(openExternal, loginController.signal).finally(() => { loginPending = null; loginController = null; });
    }
    return loginPending;
  }
  return { getToken, login, logout, cancel: () => loginController?.abort(), accountId: () => cached?.accountId,
    metadata: () => ({ email: cached?.email, planType: cached?.planType }) };
}
module.exports = { createOAuth, createTokenStore, reLogin };
