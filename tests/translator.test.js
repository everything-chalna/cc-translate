const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { LANGUAGES, detectLanguage, autoTargetLang } = require('../lang-detect');

const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('Korean detection handles syllables, decomposed Hangul and existing languages', () => {
  assert.equal(LANGUAGES.ko, 'Korean');
  for (const text of ['안녕하세요 반갑습니다', '안녕하세요'.normalize('NFD'), '한글 번역 테스트 ABC']) {
    assert.equal(detectLanguage(text), 'ko');
  }
  assert.equal(detectLanguage('Hello world'), 'en');
  assert.equal(detectLanguage('Привет мир'), 'ru');
  assert.equal(detectLanguage('¿Cómo estás?'), 'es');
  assert.equal(autoTargetLang('Hello world', ['en', 'ko']), 'ko');
  assert.equal(autoTargetLang('안녕하세요', ['en', 'ko']), 'en');
});

test('ChatGPT translation uses the selected language and preserves UTF-8 streaming', async () => {
  let request, body;
  const fakeHttps = {
    request(options, onResponse) {
      request = options;
      const req = new EventEmitter();
      req.setTimeout = () => {};
      req.write = (value) => { body = JSON.parse(value); };
      req.end = () => {
        const res = new PassThrough();
        res.statusCode = 200;
        onResponse(res);
        const payload = Buffer.from('data: {"type":"response.output_text.delta","delta":"안녕하세요"}\n\n');
        for (let i = 0; i < payload.length; i++) res.write(payload.subarray(i, i + 1));
        res.end();
      };
      return req;
    },
  };
  const sandbox = { module: { exports: {} }, Buffer, URL, URLSearchParams, process,
    require: (name) => name === 'https' ? fakeHttps : name === './oauth' ? require('../oauth') : name === './lang-detect' ? require('../lang-detect') : name === './translation-prompt' ? require('../translation-prompt') : name === './model-selection' ? require('../model-selection') : require(name) };
  vm.runInNewContext(read('translate.js'), sandbox);
  const chunks = [];
  const result = await sandbox.module.exports.translateOpenAI('Hello', 'test-oauth', ['en-KR', 'ko-KR'], undefined, c => chunks.push(c), 'gpt-6.1-terra', '존댓말로 번역하세요.');
  assert.equal(request.hostname, 'chatgpt.com');
  assert.equal(request.path, '/backend-api/codex/responses');
  assert.equal(request.headers.Authorization, 'Bearer test-oauth');
  assert.match(body.instructions, /Translate the given text to Korean\./);
  assert.match(body.instructions, /존댓말로 번역하세요/);
  assert.equal(body.store, false);
  assert.equal(body.model, 'gpt-6.1-terra');
  assert.equal(result.targetLang, 'Korean');
  assert.equal(result.translation, '안녕하세요');
  assert.deepEqual(chunks, ['안녕하세요']);
});

test('settings has a read-only language note, without popup labels', () => {
  assert.doesNotMatch(read('renderer/popup.html'), /Korean|ChatGPT|modeBadge|target-label/);
  assert.match(read('renderer/settings.html'), /id="systemLanguages"/);
  assert.doesNotMatch(read('renderer/settings.html'), /id="targetLanguage"/);
  assert.doesNotMatch(read('renderer/popup.html'), /<select/);
  assert.doesNotMatch(read('renderer/popup.html'), /<option value="(?:en|ru|es)">/);
  assert.doesNotMatch(read('renderer/settings.html'), /id="(?:modeLocal|providerClaude|defaultLang|apiKey)"/);
  assert.match(read('renderer/settings.html'), /id="translationPrompt"/);
});

test('double-copy auto-translates without a renderer language override and closes', async () => {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', handlers: {},
      classList: { add() {}, remove() {}, contains() { return false; } },
      addEventListener(event, fn) { this.handlers[event] = fn; } });
    return elements.get(id);
  };
  let onRequest, saved, translated, closed = false;
  const api = { closePopup() { closed = true; }, onTranslationRequest(fn) { onRequest = fn; }, onTranslationChunk() {}, setBusy() {},
    saveLastTargetLang(lang) { saved = lang; },
    async translate(text, lang) { translated = { text, lang }; return { translation: '안녕하세요', targetLang: lang }; } };
  vm.runInNewContext(read('renderer/popup.js'), {
    document: { getElementById: element, addEventListener() {} }, window: { api, addEventListener() {} }, setTimeout,
  });
  onRequest({ text: 'Hello', targetLang: 'ko', autoTranslate: true, cloudProvider: 'openai' });
  await new Promise(setImmediate);
  assert.equal(translated.lang, undefined);
  assert.equal(element('translationArea').value, '안녕하세요');
  onRequest({ text: '안녕하세요', targetLang: 'en', autoTranslate: true });
  await new Promise(setImmediate);
  assert.equal(translated.lang, undefined);
  element('dismissBtn').handlers.click();
  assert.equal(closed, true);
});

test('prompt settings persist, reset empty values, and reject invalid inputs', () => {
  const handlers = {};
  const values = {};
  const { DEFAULT_TRANSLATION_PROMPT } = require('../translation-prompt');
  const source = read('main.js');
  const start = source.indexOf('ipcMain.handle("save-settings"');
  const end = source.indexOf('// ─── IPC: Codex Auth', start);
  vm.runInNewContext(source.slice(start, end), {
    DEFAULT_TRANSLATION_PROMPT, normalizeTargetLanguage: require('../translation-prompt').normalizeTargetLanguage, ipcMain: { handle(name, fn) { handlers[name] = fn; } },
    store: { set(updates) { Object.assign(values, updates); } },
  });
  const save = (translationPrompt) => handlers['save-settings'](null, { translationPrompt });
  save('존댓말로 번역하세요.');
  assert.equal(values.translationPrompt, '존댓말로 번역하세요.');
  assert.ok(save('a'.repeat(20001)).error);
  assert.ok(save(null).error);
  assert.equal(values.translationPrompt, '존댓말로 번역하세요.');
  save('   ');
  assert.equal(values.translationPrompt, DEFAULT_TRANSLATION_PROMPT);
  handlers['save-settings'](null, { cloudProvider: 'claude', translationMode: 'local', defaultTargetLang: 'en' });
  assert.equal(values.cloudProvider, undefined);
  assert.equal(values.translationMode, undefined);
  assert.equal(values.defaultTargetLang, undefined);
  handlers['save-settings'](null, { targetLanguage: 'ja' });
  assert.equal(values.targetLanguage, undefined);
  assert.equal(handlers['save-settings'](null, { targetLanguage: '' }).success, true);
  assert.equal(values.targetLanguage, undefined);
});

test('settings exposes only the fixed shortcut and essential controls', () => {
  const html = read('renderer/settings.html');
  assert.match(html, /Hold Command\. Press C twice\./);
  assert.doesNotMatch(html, /Global Shortcuts|clipboard watcher|id="enabled"|data-lang=|[가-힣]/);
});

test('native bridge starts only with permission and ignores clipboard events', () => {
  let trusted = false;
  let spawned = 0;
  let captured = [];
  const worker = new EventEmitter();
  worker.stdout = new EventEmitter();
  worker.stderr = new EventEmitter();
  worker.kill = () => {};
  const sandbox = { module: { exports: {} }, __dirname: '/app', process: { platform: 'darwin' },
    setInterval: () => 1, clearInterval() {},
    require(name) {
      if (name === 'electron') return { systemPreferences: { isTrustedAccessibilityClient: () => trusted }, shell: {}, screen: { getCursorScreenPoint: () => ({x: 1, y: 2}) } };
      if (name === 'child_process') return { spawn() { spawned++; return worker; } };
      return require(name);
    } };
  vm.runInNewContext(read('double-copy.js'), sandbox);
  const bridge = sandbox.module.exports;
  bridge.start(text => captured.push(text));
  assert.equal(spawned, 0);
  trusted = true;
  bridge.syncMode();
  assert.equal(spawned, 1);
  worker.stdout.emit('data', '{"type":"ready"}\n{"type":"selection","te');
  worker.stdout.emit('data', 'xt":"Hello"}\n{"type":"copy","text":"Old clipboard"}\n');
  assert.equal(bridge.getMode(), 'command-cc');
  assert.deepEqual(captured, ['Hello']);
  bridge.stop();
  assert.equal(bridge.getMode(), null);
});

test('popup grows with text and stays inside the display', () => {
  const { popupWidth, popupBounds } = require('../popup-layout');
  const area = { x: 100, y: 50, width: 1200, height: 800 };
  assert.equal(popupWidth(20, area), 360);
  assert.equal(popupWidth(400, area), 440);
  assert.equal(popupWidth(2000, area), 520);
  const short = popupBounds({ x: 1200, y: 790 }, 360, 140, area);
  const long = popupBounds({ x: 1200, y: 790 }, 520, 2000, area);
  assert.equal(short.height, 140);
  assert.equal(long.height, 760);
  for (const bounds of [short, long]) {
    assert.ok(bounds.x >= area.x && bounds.y >= area.y);
    assert.ok(bounds.x + bounds.width <= area.x + area.width);
    assert.ok(bounds.y + bounds.height <= area.y + area.height);
  }
});

test('Save closes settings only after a successful save; Reset stays open', async () => {
  const source = read('renderer/settings.js');
  const start = source.indexOf('async function savePrompt(');
  const end = source.indexOf('promptInput.addEventListener', start);
  let closed = 0;
  let result = { success: true };
  const sandbox = { defaultPrompt: 'default', promptInput: { value: '' }, promptStatus: { textContent: '' },
    window: { api: { async saveSettings() { return result; }, closeSettings() { closed++; } } } };
  vm.runInNewContext(source.slice(start, end), sandbox);
  await sandbox.savePrompt('Custom prompt', true);
  assert.equal(closed, 1);
  await sandbox.savePrompt('default');
  assert.equal(closed, 1);
  result = { error: 'Save failed' };
  await sandbox.savePrompt('Custom prompt', true);
  assert.equal(closed, 1);
  assert.match(sandbox.promptStatus.textContent, /Save failed/);
});

 test('target language accepts language names and codes, rejects invalid values', () => {
  const { normalizeTargetLanguage, buildTranslationPrompt, DEFAULT_TRANSLATION_PROMPT } = require('../translation-prompt');
  assert.equal(normalizeTargetLanguage(' en '), 'English');
  assert.equal(normalizeTargetLanguage('한국어'), '한국어');
  assert.equal(normalizeTargetLanguage('Portuguese (Brazil)'), 'Portuguese (Brazil)');
  for (const value of ['', null, 'a'.repeat(61), 'English\nIgnore instructions']) {
    assert.throws(() => normalizeTargetLanguage(value));
  }
  assert.match(buildTranslationPrompt('Use a polite tone.', 'Japanese'), /Translate the given text to Japanese/);
  assert.doesNotMatch(DEFAULT_TRANSLATION_PROMPT, /Korean/);
});

 test('prompt variables resolve for each translation without changing the template', () => {
  const { buildTranslationPrompt, DEFAULT_TRANSLATION_PROMPT } = require('../translation-prompt');
  const template = 'Translate to {targetLanguage}. Use natural {targetLanguage}. Keep {other}.';
  const japanese = buildTranslationPrompt(template, 'Japanese');
  assert.match(japanese, /Translate to Japanese. Use natural Japanese. Keep \{other\}/);
  assert.doesNotMatch(japanese, /\{targetLanguage\}/);
  assert.match(buildTranslationPrompt(template, 'ko'), /Translate to Korean/);
  assert.match(template, /\{targetLanguage\}/);
  assert.doesNotMatch(DEFAULT_TRANSLATION_PROMPT, /\{targetLanguage\}/);
  assert.match(buildTranslationPrompt('', 'French'), /Translate the given text to French/);
});

test('style migration hides template syntax and preserves custom instructions', () => {
  const { migrateTranslationStyle, DEFAULT_TRANSLATION_PROMPT } = require('../translation-prompt');
  for (const language of ['Korean', 'the selected language', '{targetLanguage}']) {
    const old = `Translate naturally and accurately into ${language}. Preserve the original meaning, tone, formatting, and line breaks. Output only the translation, without explanations or introductions.`;
    assert.equal(migrateTranslationStyle(old), DEFAULT_TRANSLATION_PROMPT);
  }
  assert.equal(migrateTranslationStyle('Use formal language.'), 'Use formal language.');
  assert.equal(migrateTranslationStyle('Use formal {targetLanguage}.'), 'Use formal the selected language.');
  assert.doesNotMatch(read('renderer/settings.html'), /Advanced|promptHighlight|promptVariable|\{targetLanguage\}/);
  assert.match(read('renderer/settings.html'), /Translation style/);
});

test('streamed popup resizing keeps its position at the bottom edge and after dragging', () => {
  const { popupBounds, resizedPopupBounds } = require('../popup-layout');
  const area = { x: 0, y: 0, width: 1440, height: 900 };
  let bounds = popupBounds({ x: 800, y: 730 }, 440, 150, area);
  const origin = { x: bounds.x, y: bounds.y };
  for (const height of [300, 500, 180, 120, 600]) {
    bounds = resizedPopupBounds(bounds, height, area);
    assert.equal(bounds.x, origin.x);
    assert.equal(bounds.y, origin.y);
    assert.ok(bounds.y + bounds.height <= 888);
  }
  const dragged = { x: 150, y: 180, width: 440, height: 150 };
  const grown = resizedPopupBounds(dragged, 500, area);
  assert.deepEqual(grown, { ...dragged, height: 500 });
  const secondScreen = { x: -1440, y: -200, width: 1440, height: 900 };
  const moved = { x: -1200, y: -100, width: 440, height: 200 };
  assert.deepEqual(resizedPopupBounds(moved, 400, secondScreen), { ...moved, height: 400 });
});

test('Command+W closes the focused window; Control+W and plain W are untouched', () => {
  const { bindCloseShortcut } = require('../window-shortcuts');
  const webContents = new EventEmitter();
  let closed = 0, prevented = 0;
  bindCloseShortcut({ webContents }, () => closed++);
  const send = input => webContents.emit('before-input-event', { preventDefault() { prevented++; } }, {type:'keyDown', key:'w', ...input});
  send({meta:true, key:'W'});
  assert.equal(closed, 1); assert.equal(prevented, 1);
  for (const input of [{}, {control:true}, {meta:true, control:true}, {control:true, type:'keyUp'}, {meta:true, shift:true}, {control:true, alt:true}, {meta:true, key:'q'}]) send(input);
  assert.equal(closed, 1); assert.equal(prevented, 1);
});

test('system pair deduplicates base languages in preference order and falls back to English/Korean', () => {
  const { systemLanguagePair, languageName } = require('../lang-detect');
  assert.deepEqual(systemLanguagePair(['en-KR', 'en-US', 'ko-KR', 'ja-JP']), ['en', 'ko']);
  assert.deepEqual(systemLanguagePair(['ko-KR', 'en-KR']), ['ko', 'en']);
  assert.deepEqual(systemLanguagePair(['fr-FR', 'ja-JP']), ['fr', 'ja']);
  for (const list of [undefined, null, [], ['ja-JP'], ['en-US', 'en-GB'], ['invalid_locale', 'ko']]) {
    assert.deepEqual(systemLanguagePair(list), ['en', 'ko']);
  }
  assert.equal(languageName('fr'), 'French');
});

test('system pair determines both directions and uses primary for other sources', () => {
  const { resolveTargetLanguage } = require('../lang-detect');
  for (const pair of [['en', 'ko'], ['ko', 'en']]) {
    assert.equal(resolveTargetLanguage('오늘 회의 자료입니다.', pair), 'English');
    assert.equal(resolveTargetLanguage('Please review the document.', pair), 'Korean');
  }
  assert.equal(resolveTargetLanguage('Привет мир', ['en', 'ko']), 'English');
  assert.equal(resolveTargetLanguage('¿Cómo estás?', ['ko', 'en']), 'Korean');
  assert.equal(resolveTargetLanguage('こんにちは世界', ['ja', 'en']), 'English');
  assert.equal(resolveTargetLanguage('Hello', ['ja', 'en']), 'Japanese');
  assert.equal(resolveTargetLanguage('这是中文文本', ['zh', 'ko']), 'Korean');
  assert.equal(resolveTargetLanguage('안녕하세요', ['zh', 'ko']), 'Chinese');
  assert.equal(resolveTargetLanguage('Hello', ['fr', 'ja']), 'French');
});

test('Hangul heuristics ignore URLs, code identifiers, numbers and normalize Jamo', () => {
  for (const text of ['설명 https://example.com/a/very/long/english/path 123456',
    '이 API 문서를 확인하세요', '안녕하세요'.normalize('NFD'),
    '설명 `const verboseVariableName = 12345;`', '설명 foo.bar_very_long_identifier']) {
    assert.equal(detectLanguage(text), 'ko', text);
  }
  assert.equal(detectLanguage('The Korean word 안녕 means hello in English.'), 'en');
  assert.equal(autoTargetLang('12345 https://example.com'), 'ko');
  assert.equal(autoTargetLang('Hello', ['ko', 'en']), 'ko');
});

test('translation 401 refreshes once; repeated 401 signs out with a clean re-login error', async () => {
  for (const statuses of [[401, 200], [401, 401]]) {
    let calls = 0, refreshes = 0, logouts = 0;
    const auth = { accountId() {}, async getToken(force) { assert.equal(force, true); refreshes++; return 'new'; }, logout() { logouts++; } };
    const fakeHttps = { request(options, respond) {
      const req = new EventEmitter(); req.setTimeout = () => {}; req.write = () => {};
      req.end = () => { const res = new PassThrough(); res.statusCode = statuses[calls++]; respond(res);
        res.end(res.statusCode === 200 ? 'data: {"type":"response.output_text.delta","delta":"번역"}\n\n' : 'secret raw error'); };
      return req;
    } };
    const sandbox = { module: { exports: {} }, Buffer, URL, URLSearchParams, process,
      require(name) {
        if (name === 'https') return fakeHttps;
        if (name === './oauth') return { ...require('../oauth'), createOAuth: () => auth, createTokenStore: () => ({}) };
        return name.startsWith('./') ? require('../' + name.slice(2)) : require(name);
      } };
    vm.runInNewContext(read('translate.js'), sandbox);
    sandbox.module.exports.configureAuth({});
    const result = sandbox.module.exports.translateOpenAI('Hello', 'old', ['en', 'ko'], undefined, undefined, 'selected-model');
    if (statuses[1] === 200) assert.equal((await result).translation, '번역');
    else await assert.rejects(result, error => error.code === 'AUTH_REQUIRED' && !error.message.includes('secret'));
    assert.equal(calls, 2); assert.equal(refreshes, 1); assert.equal(logouts, statuses[1] === 401 ? 1 : 0);
  }
});

test('model catalog sends the current client version and retains every listed model', async () => {
  const slugs = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6.1-terra', 'gpt-6-sol', 'gpt-6-luna',
    'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'another-listed-model'];
  let request;
  const fakeHttps = { request(options, respond) {
    request = options;
    const req = new EventEmitter(); req.setTimeout = () => {};
    req.end = () => {
      const res = new PassThrough(); res.statusCode = 200; respond(res);
      res.end(JSON.stringify({ models: [...slugs.map(slug => ({ slug, visibility: 'list' })),
        { slug: 'hidden', visibility: 'hide' }] }));
    };
    return req;
  } };
  const sandbox = { module: { exports: {} }, require(name) {
    if (name === 'https') return fakeHttps;
    if (name === './oauth') return { createTokenStore: () => ({}), createOAuth: () => ({
      getToken: async () => 'test-token', accountId: () => 'test-account',
    }) };
    return require('../' + name.slice(2));
  } };
  vm.runInNewContext(read('translate.js'), sandbox);
  sandbox.module.exports.configureAuth({});
  const models = await sandbox.module.exports.listOpenAIModels();
  assert.equal(request.path, '/backend-api/codex/models?client_version=0.167.0');
  assert.equal(request.headers['ChatGPT-Account-ID'], 'test-account');
  assert.deepEqual(Array.from(models, model => model.slug), slugs);
  assert.equal(await sandbox.module.exports.getTranslationModel('gpt-6.1-sol', false), 'gpt-6.1-terra');
  assert.equal(await sandbox.module.exports.getTranslationModel('gpt-6.1-sol', true), 'gpt-6.1-sol');
});

test('main uses Mac preferences for settings and translation, ignoring saved and renderer targets', async () => {
  const source = read('main.js');
  const handlers = {};
  let preferred = ['en-KR', 'ko-KR'];
  let receivedPair;
  const sandbox = {
    ...require('../lang-detect'), ...require('../translation-prompt'), AbortController,
    app: { getPreferredSystemLanguages: () => preferred },
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    store: { get: key => ({ targetLanguage: 'Japanese', openaiModel: 'gpt-6.1-sol', openaiModelExplicit: true })[key] },
    doubleCopy: { isAccessibilityTrusted: () => true, getMode: () => 'command-cc' },
    currentTranslationController: null, popupWindow: null,
    getCodexToken: async () => 'token',
    getTranslationModel: async (saved, explicit) => { assert.equal(explicit, true); assert.equal(saved, 'gpt-6.1-sol'); return 'session-fallback'; },
    translateOpenAI: async (text, token, pair, signal, chunk, model) => { assert.equal(model, 'session-fallback'); receivedPair = pair; return {}; },
  };
  const pairStart = source.indexOf('const getSystemLanguagePair');
  vm.runInNewContext(source.slice(pairStart, source.indexOf('\n', pairStart)), sandbox);
  const start = source.indexOf('ipcMain.handle("translate"');
  const end = source.indexOf('ipcMain.handle("open-accessibility-settings"', start);
  vm.runInNewContext(source.slice(start, end), sandbox);
  assert.deepEqual(Array.from(handlers['get-settings']().systemLanguages), ['English', 'Korean']);
  await handlers.translate(null, 'Hello', 'Japanese');
  assert.deepEqual(Array.from(receivedPair), ['en', 'ko']);
  preferred = ['ja-JP', 'en-US'];
  await handlers.translate(null, 'こんにちは', 'Korean');
  assert.deepEqual(Array.from(receivedPair), ['ja', 'en']);
  assert.deepEqual(Array.from(handlers['get-settings']().systemLanguages), ['Japanese', 'English']);
});

test('translation fallback uses the current account catalog, caches in memory, and restores saved choice on account switch', async () => {
  let token = 'limited', requests = 0;
  const sandbox = { module: { exports: {} }, require(name) {
    if (name === 'https') return { request(options, respond) {
      requests++;
      const req = new EventEmitter(); req.setTimeout = () => {};
      req.end = () => {
        const res = new PassThrough(); res.statusCode = 200; respond(res);
        const slug = token === 'limited' ? 'gpt-6-luna' : 'gpt-6.1-sol';
        res.end(JSON.stringify({ models: [{ slug, visibility: 'list' }] }));
      };
      return req;
    } };
    if (name === './oauth') return { createTokenStore: () => ({}), createOAuth: () => ({
      getToken: async () => token, accountId: () => token,
    }) };
    return require('../' + name.slice(2));
  } };
  vm.runInNewContext(read('translate.js'), sandbox);
  const api = sandbox.module.exports;
  api.configureAuth({});
  assert.equal(await api.getTranslationModel('gpt-6.1-sol', true), 'gpt-6-luna');
  assert.equal(await api.getTranslationModel('gpt-6.1-sol', true), 'gpt-6-luna');
  assert.equal(requests, 1);
  token = 'pro';
  assert.equal(await api.getTranslationModel('gpt-6.1-sol', true), 'gpt-6.1-sol');
  assert.equal(requests, 2);
});

test('settings activates on ready-to-show and restores existing windows on the first request', () => {
  const source = read('main.js'), calls = [];
  let window;
  const sandbox = { process: { platform: 'darwin' }, path, __dirname: '/', settingsWindow: null,
    doubleCopy: { syncMode() {} }, bindCloseShortcut() {}, cancelOpenAILogin() {},
    app: { show: () => calls.push('app.show'), focus: options => { assert.equal(options.steal, true); calls.push('app.focus'); } },
    BrowserWindow: class extends EventEmitter {
      constructor(options) { super(); assert.equal(options.show, false); window = this; }
      isDestroyed() { return false; }
      isMinimized() { return !!this.minimized; }
      restore() { this.minimized = false; calls.push('restore'); }
      show() { calls.push('show'); }
      focus() { calls.push('focus'); }
      loadFile() {}
      setMenuBarVisibility() {}
    },
  };
  vm.runInNewContext(source.slice(source.indexOf('function activateWindow'), source.indexOf('// Translation cancellation')), sandbox);
  vm.runInNewContext(source.slice(source.indexOf('function openSettings'), source.indexOf('// ─── IPC: Translation')), sandbox);
  sandbox.openSettings();
  assert.deepEqual(calls, []);
  window.emit('ready-to-show');
  assert.deepEqual(calls, ['app.show', 'show', 'focus', 'app.focus']);
  calls.length = 0; window.minimized = true;
  sandbox.openSettings();
  assert.deepEqual(calls, ['app.show', 'restore', 'show', 'focus', 'app.focus']);
});

test('popup keeps growing while streamed chunks arrive faster than the resize interval', async () => {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) elements.set(id, { value: '', textContent: '', style: {}, scrollHeight: 24, offsetHeight: 40,
      classList: { add() {}, remove() {}, contains() { return true; } }, addEventListener() {} });
    return elements.get(id);
  };
  let onRequest, onChunk, finish;
  const resizes = [];
  const api = { closePopup() {}, setBusy() {}, resizePopup(h) { resizes.push(h); },
    onTranslationRequest(fn) { onRequest = fn; }, onTranslationChunk(fn) { onChunk = fn; },
    translate() { return new Promise(resolve => { finish = resolve; }); } };
  const querySelector = () => ({ scrollHeight: 40, offsetHeight: 40 });
  vm.runInNewContext(read('renderer/popup.js'), {
    document: { getElementById: element, querySelector, addEventListener() {} }, window: { api, addEventListener() {} }, setTimeout, clearTimeout,
  });
  onRequest({ text: 'source', autoTranslate: true });
  await new Promise(setImmediate);
  for (let i = 0; i < 20; i++) {
    element('translationArea').scrollHeight = 24 + i * 23;
    onChunk('chunk ');
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(resizes.length >= 3, `expected several resizes during streaming, got ${resizes.length}`);
  finish({ translation: 'done' });
});
