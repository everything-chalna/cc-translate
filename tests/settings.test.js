const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const tick = () => new Promise(setImmediate);
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function screen(overrides = {}, persisted = {}) {
  const elements = new Map();
  function element() { return { value: '', textContent: '', hidden: false, disabled: false, children: [], handlers: {},
    addEventListener(event, fn) { this.handlers[event] = fn; },
    replaceChildren(...children) { this.children = children; this.value = children[0]?.value || ''; },
    appendChild(child) { this.children.push(child); if (!this.value) this.value = child.value; },
  }; }
  for (const [, id] of read('renderer/settings.html').matchAll(/id="([^"]+)"/g)) elements.set(id, element());
  for (const id of ['logoutBtn', 'cancelLoginBtn', 'retryModelsBtn']) elements.get(id).hidden = true;
  let closed = 0;
  const settings = { systemLanguages: ['English', 'Korean'], defaultTranslationPrompt: 'Default style', translationPrompt: 'Custom style', openaiModel: 'small', ...persisted };
  const api = {
    getSettings: async () => ({ ...settings }), getCodexStatus: async () => ({ authorized: true }),
    getOpenAIModels: async () => ({ models: [{ slug: 'small', displayName: 'Small' }, { slug: 'large', displayName: 'Large' }] }),
    saveSettings: async updates => { Object.assign(settings, updates); return { success: true }; },
    closeSettings() { closed++; }, loginOpenAI: async () => ({ success: true }),
    logoutOpenAI: async () => ({ success: true }), cancelOpenAILogin: async () => ({ success: true }),
    openAccessibilitySettings: async () => ({}), ...overrides,
  };
  const context = { document: {
    getElementById(id) { assert.ok(elements.has(id), `Missing HTML id: ${id}`); return elements.get(id); },
    createElement: element, querySelector: () => ({}),
  }, window: { api, addEventListener() {} },
    setTimeout: () => 1, clearTimeout() {}, setInterval() {}, ResizeObserver: class { observe() {} },
  };
  vm.runInNewContext(read('renderer/settings.js'), context);
  return { elements, api, settings, context, closed: () => closed,
    click: id => elements.get(id).handlers.click(), change: id => elements.get(id).handlers.change() };
}

test('settings shows the system language pair and saved model; style persists across reopening', async () => {
  const s = screen(); await tick();
  assert.equal(s.elements.get('systemLanguages').textContent, "Translates between your Mac's two main languages: English ↔ Korean");
  assert.equal(s.elements.get('openaiModel').value, 'small');
  assert.equal(s.elements.get('openaiModel').disabled, false);
  s.elements.get('translationPrompt').value = 'Formal';
  await s.click('savePrompt');
  assert.equal(s.closed(), 1);
  const reopened = screen({}, s.settings); await tick();
  assert.equal(reopened.elements.has('targetLanguage'), false);
  assert.equal(reopened.elements.get('translationPrompt').value, 'Formal');
  assert.doesNotMatch(read('renderer/settings.html'), /Translate to|targetLanguage/);
});

test('model changes save; failures restore the saved model and do not claim success', async () => {
  const s = screen(); await tick();
  s.elements.get('openaiModel').value = 'large'; await s.change('openaiModel');
  assert.equal(s.settings.openaiModel, 'large');
  s.api.saveSettings = async () => ({ error: 'Disk unavailable' });
  s.elements.get('openaiModel').value = 'small'; await s.change('openaiModel');
  assert.equal(s.elements.get('openaiModel').value, 'large');
  assert.match(s.elements.get('status').textContent, /Disk unavailable/);
});

test('missing saved model stays saved and visible until the user picks an available model', async () => {
  const s = screen({ getOpenAIModels: async () => ({ models: [] }),
    getCodexStatus: async () => ({ authorized: true, email: 'owner@example.com', planType: 'pro' }) }); await tick();
  assert.equal(s.elements.get('codexStatus').textContent, 'Signed in as owner@example.com (Pro)');
  assert.equal(s.elements.get('retryModelsBtn').hidden, false);
  assert.equal(s.elements.get('openaiModel').disabled, true);
  s.api.getOpenAIModels = async () => ({ models: [{ slug: 'replacement' }] });
  let saves = 0;
  s.api.saveSettings = async updates => { saves++; Object.assign(s.settings, updates); return {}; };
  await s.click('retryModelsBtn');
  assert.equal(saves, 0);
  assert.equal(s.settings.openaiModel, 'small');
  assert.equal(s.elements.get('openaiModel').value, 'small');
  assert.equal(s.elements.get('openaiModel').disabled, false);
  assert.equal(s.elements.get('openaiModelHint').textContent, "small isn't available for this account (plan Pro). Sign in with another account or pick a model.");
  s.elements.get('openaiModel').value = 'replacement';
  await s.change('openaiModel');
  assert.equal(s.settings.openaiModel, 'replacement');
  assert.equal(s.elements.get('openaiModelHint').textContent, '');
});

test('sign-in errors persist; retry succeeds; sign-out updates buttons and leaves settings intact', async () => {
  const s = screen({ getCodexStatus: async () => ({ authorized: false }), loginOpenAI: async () => ({ error: 'Sign-in timed out' }) }); await tick();
  await s.click('openaiLoginBtn');
  assert.equal(s.elements.get('openaiLoginBtn').disabled, false);
  assert.equal(s.elements.get('openaiLoginBtn').textContent, 'Sign in again');
  assert.match(s.elements.get('codexStatus').textContent, /timed out/);
  assert.equal(s.elements.get('cancelLoginBtn').hidden, true);
  s.api.loginOpenAI = async () => ({}); s.api.getCodexStatus = async () => ({ authorized: true });
  await s.click('openaiLoginBtn');
  assert.equal(s.elements.get('openaiLoginBtn').textContent, 'Sign in again');
  assert.equal(s.elements.get('logoutBtn').hidden, false);
  await s.click('logoutBtn');
  assert.equal(s.elements.get('logoutBtn').hidden, true);
  assert.equal(s.elements.get('openaiLoginBtn').textContent, 'Sign in');
  assert.equal(s.settings.openaiModel, 'small');
  assert.equal(s.elements.get('openaiModel').disabled, true);
});

test('cancel and sign-out IPC rejection are visible and recoverable', async () => {
  const login = deferred();
  const s = screen({ loginOpenAI: () => login.promise,
    cancelOpenAILogin: async () => { throw Error(); }, logoutOpenAI: async () => { throw Error(); } }); await tick();
  const pending = s.click('openaiLoginBtn');
  assert.equal(s.elements.get('logoutBtn').disabled, true);
  await s.click('cancelLoginBtn');
  assert.match(s.elements.get('codexStatus').textContent, /Could not cancel/);
  login.resolve({ error: 'Cancelled' }); await pending;
  await s.click('logoutBtn');
  assert.match(s.elements.get('codexStatus').textContent, /Could not sign out/);
  assert.equal(s.elements.get('logoutBtn').disabled, false);
});

test('late initial auth and model requests cannot overwrite new auth state', async () => {
  const initialStatus = deferred(); let statusCalls = 0;
  const s = screen({ getCodexStatus: () => ++statusCalls === 1 ? initialStatus.promise : Promise.resolve({ authorized: true }) });
  await tick(); await s.click('openaiLoginBtn'); initialStatus.resolve({ authorized: false }); await tick();
  assert.match(s.elements.get('codexStatus').textContent, /Connected/);
  const catalog = deferred(); s.api.getOpenAIModels = () => catalog.promise;
  const pending = s.click('retryModelsBtn'); await s.click('logoutBtn');
  catalog.resolve({ models: [{ slug: 'obsolete' }] }); await pending;
  assert.equal(s.settings.openaiModel, 'small');
  assert.match(s.elements.get('codexStatus').textContent, /Signed out/);
});

test('owner model migration replaces any saved model once, then preserves later choices', () => {
  const source = read('main.js');
  const migration = source.slice(source.indexOf('// One-time migration'), source.indexOf('// Preserve custom style'));
  const { DEFAULT_OPENAI_MODEL } = require('../translate');
  assert.equal(DEFAULT_OPENAI_MODEL, 'gpt-6.1-sol');
  assert.match(source, /openaiModel: DEFAULT_OPENAI_MODEL/);
  for (const value of [undefined, '', 'gpt-5.6-luna', 'custom-model']) {
    const values = { openaiModel: value };
    const store = { get: k => values[k], set: updates => Object.assign(values, updates) };
    vm.runInNewContext(migration, { store, DEFAULT_OPENAI_MODEL });
    assert.equal(values.openaiModel, 'gpt-6.1-sol');
    values.openaiModel = 'later-choice';
    vm.runInNewContext(migration, { store, DEFAULT_OPENAI_MODEL });
    assert.equal(values.openaiModel, 'later-choice');
  }
});

test('main validates all settings before writing and reports disk failure', () => {
  const source = read('main.js'); const handlers = {}; let values = {};
  const store = { set(updates) { Object.assign(values, updates); } };
  vm.runInNewContext(source.slice(source.indexOf('ipcMain.handle("save-settings"'), source.indexOf('// ─── IPC: Codex Auth')), {
    store, ipcMain: { handle: (name, fn) => { handlers[name] = fn; } }, ...require('../translation-prompt'),
  });
  const save = data => handlers['save-settings'](null, data);
  assert.ok(save({ openaiModel: 'valid', translationPrompt: null }).error);
  assert.deepEqual(values, {});
  for (const openaiModel of ['', null, {}, 'spaces forbidden']) assert.ok(save({ openaiModel }).error);
  assert.ok(save(null).error);
  assert.equal(save({ targetLanguage: 'auto', openaiModel: 'small' }).success, true);
  assert.equal(values.targetLanguage, undefined);
  store.set = () => { throw Error('raw filesystem error'); };
  assert.match(save({ translationPrompt: 'Formal' }).error, /Could not save settings/);
});

test('every settings API call is exposed by preload and mapped to a main handler', () => {
  const calls = new Set([...read('renderer/settings.js').matchAll(/window\.api\.(\w+)/g)].map(m => m[1]));
  let api;
  vm.runInNewContext(read('preload.js'), { process, require: () => ({
    contextBridge: { exposeInMainWorld(_, exposed) { api = exposed; } },
    ipcRenderer: { invoke: name => name, send: name => name, on() {} },
  }) });
  for (const name of calls) {
    assert.equal(typeof api[name], 'function', name);
    const channel = api[name]();
    assert.ok(read('main.js').includes(`"${channel}"`), `Missing main IPC: ${channel}`);
  }
});
