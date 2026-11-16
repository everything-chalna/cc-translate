const openaiModelSelect = document.getElementById("openaiModel");
const openaiModelHint = document.getElementById("openaiModelHint");
const codexStatusEl = document.getElementById("codexStatus");
const openaiLoginBtn = document.getElementById("openaiLoginBtn");
const accessibilityHint = document.getElementById("accessibilityHint");
const accessibilityBtn = document.getElementById("accessibilityBtn");
const statusEl = document.getElementById("status");
const promptInput = document.getElementById("translationPrompt");
const promptStatus = document.getElementById("promptStatus");
const systemLanguagesNote = document.getElementById("systemLanguages");
const cancelLoginBtn = document.getElementById("cancelLoginBtn");
const logoutBtn = document.getElementById("logoutBtn");
const retryModelsBtn = document.getElementById("retryModelsBtn");
let defaultPrompt = "";
let savedModel = "";
let explicitChoice = false;
let resolvedModel = "";
let planType = "unknown";
const planLabel = value => value ? value.charAt(0).toUpperCase() + value.slice(1) : "unknown";
let modelVersion = 0;
let authVersion = 0;
let authBusy = false;
let modelSaving = false;
function showAuthError(message) {
  codexStatusEl.textContent = message;
  codexStatusEl.className = "codex-status err";
}
function setAuthBusy(busy) {
  authBusy = busy;
  openaiLoginBtn.disabled = busy;
  logoutBtn.disabled = busy;
}
function showModel(slug) {
  openaiModelSelect.replaceChildren();
  if (!slug) return;
  const option = document.createElement("option");
  option.value = slug;
  option.textContent = slug;
  openaiModelSelect.appendChild(option);
  openaiModelSelect.value = slug;
}
function showSaved() {
  statusEl.textContent = "Saved";
  clearTimeout(showSaved._timer);
  showSaved._timer = setTimeout(() => { statusEl.textContent = ""; }, 1500);
}
function refreshAccessibilityStatus(accessibility) {
  accessibilityHint.hidden = accessibility?.trusted && accessibility?.mode === "command-cc";
}
async function loadSettings() {
  try {
    const settings = await window.api.getSettings();
    systemLanguagesNote.textContent = `Translates between your Mac's two main languages: ${settings.systemLanguages.join(' ↔ ')}`;
    defaultPrompt = settings.defaultTranslationPrompt;
    promptInput.value = settings.translationPrompt || defaultPrompt;
    refreshAccessibilityStatus(settings.accessibility);
    savedModel = settings.openaiModel || "";
    explicitChoice = settings.openaiModelExplicit === true;
    showModel(savedModel);
    const authorized = await updateCodexStatus();
    if (authorized && !authBusy) await loadOpenAIModels(savedModel);
    else if (!authBusy) openaiModelHint.textContent = "Sign in to load available models.";
  } catch { statusEl.textContent = "Could not load settings."; }
}
async function savePrompt(value, closeAfterSave = false) {
  try {
    const result = await window.api.saveSettings({ translationPrompt: value });
    if (result.error) throw new Error(result.error);
    promptInput.value = value.trim() || defaultPrompt;
    promptStatus.textContent = !closeAfterSave
      ? "Style saved."
      : "Saved. Applies to the next translation.";
    if (closeAfterSave) window.api.closeSettings();
  } catch (err) { promptStatus.textContent = "Could not save: " + err.message; }
}
promptInput.addEventListener("input", () => { promptStatus.textContent = "Unsaved changes"; });
document.getElementById("savePrompt").addEventListener("click", () => savePrompt(promptInput.value, true));
document.getElementById("resetPrompt").addEventListener("click", () => savePrompt(defaultPrompt));
accessibilityBtn.addEventListener("click", () => window.api.openAccessibilitySettings());
window.addEventListener("focus", async () => {
  try { refreshAccessibilityStatus((await window.api.getSettings()).accessibility); } catch {}
});

// Ignore catalog responses from an earlier login/logout or retry.
async function loadOpenAIModels(selectedSlug = savedModel) {
  const version = ++modelVersion;
  openaiModelSelect.disabled = true;
  retryModelsBtn.hidden = true;
  showModel(selectedSlug);
  openaiModelHint.textContent = "Loading…";
  try {
    const result = await window.api.getOpenAIModels();
    if (version !== modelVersion) return;
    if (result.error) throw new Error(result.error);
    const models = result.models || [];
    if (!models.length) throw new Error("No models are available for this account.");
    const available = models.some(m => m.slug === selectedSlug);
    const defaultSlug = modelSelection.defaultModel(models);
    resolvedModel = modelSelection.resolveModel(models, selectedSlug, explicitChoice);
    showModel("");
    for (const m of models) {
      const opt = document.createElement("option");
      opt.value = m.slug;
      opt.textContent = modelSelection.modelLabel(m, defaultSlug);
      opt.title = m.description;
      openaiModelSelect.appendChild(opt);
    }
    openaiModelSelect.value = resolvedModel;
    openaiModelSelect.disabled = false;
    openaiModelHint.textContent = explicitChoice && !available && selectedSlug
      ? `${selectedSlug} isn't available for this account (plan ${planType}). Sign in with another account or pick a model.`
      : "";
  } catch (err) {
    if (version !== modelVersion) return;
    showModel(savedModel);
    openaiModelHint.textContent = "Couldn't load model list: " + err.message;
    retryModelsBtn.hidden = false;
  }
}
retryModelsBtn.addEventListener("click", () => loadOpenAIModels());
openaiModelSelect.addEventListener("change", async () => {
  if (modelSaving) return;
  modelSaving = true;
  openaiLoginBtn.disabled = true;
  logoutBtn.disabled = true;
  openaiModelSelect.disabled = true;
  clearTimeout(showSaved._timer);
  statusEl.textContent = "Saving…";
  try {
    const next = openaiModelSelect.value;
    const result = await window.api.saveSettings({ openaiModel: next });
    if (result.error) throw new Error(result.error);
    savedModel = next;
    explicitChoice = true;
    resolvedModel = next;
    openaiModelHint.textContent = "";
    showSaved();
  } catch (err) {
    openaiModelSelect.value = resolvedModel;
    statusEl.textContent = "Could not save model: " + err.message;
  } finally {
    modelSaving = false;
    openaiLoginBtn.disabled = authBusy;
    logoutBtn.disabled = authBusy;
    openaiModelSelect.disabled = authBusy || logoutBtn.hidden;
  }
});

async function updateCodexStatus() {
  const version = authVersion;
  try {
    const status = await window.api.getCodexStatus();
    if (version !== authVersion) return false;
    planType = planLabel(status.planType);
    codexStatusEl.textContent = status.error || (status.authorized
      ? status.email ? `Signed in as ${status.email} (${planType})` : "Connected — sign in again to show account details"
      : "Not connected");
    logoutBtn.hidden = !status.authorized && !status.error;
    codexStatusEl.className = "codex-status " + (status.authorized ? "ok" : "err");
    openaiLoginBtn.textContent = status.authorized ? "Sign in again" : status.error ? "Sign in again" : "Sign in";
    return status.authorized;
  } catch {
    if (version !== authVersion) return false;
    showAuthError("Connection unavailable. Please sign in again.");
    openaiLoginBtn.textContent = "Sign in again";
    return false;
  }
}

openaiLoginBtn.addEventListener("click", async () => {
  if (authBusy || modelSaving) return;
  ++authVersion;
  ++modelVersion;
  setAuthBusy(true);
  openaiModelSelect.disabled = true;
  retryModelsBtn.hidden = true;
  cancelLoginBtn.hidden = false;
  openaiLoginBtn.textContent = "Signing in…";
  codexStatusEl.textContent = "Finish signing in in your browser.";
  codexStatusEl.className = "codex-status";
  try {
    const result = await window.api.loginOpenAI();
    if (result.error) throw new Error(result.error);
    cancelLoginBtn.hidden = true;
    if (await updateCodexStatus()) loadOpenAIModels();
  } catch (err) {
    showAuthError(err.message || "Sign-in failed. Please retry.");
    openaiLoginBtn.textContent = "Sign in again";
    openaiModelHint.textContent = "Sign in again or retry loading models.";
    retryModelsBtn.hidden = false;
  } finally {
    setAuthBusy(false);
    cancelLoginBtn.hidden = true;
  }
});
cancelLoginBtn.addEventListener("click", async () => {
  try {
    const result = await window.api.cancelOpenAILogin();
    if (result.error) throw new Error(result.error);
  } catch { showAuthError("Could not cancel sign-in. Close Settings or retry Cancel."); }
});
logoutBtn.addEventListener("click", async () => {
  if (authBusy || modelSaving) return;
  ++authVersion;
  ++modelVersion;
  setAuthBusy(true);
  openaiModelSelect.disabled = true;
  retryModelsBtn.hidden = true;
  try {
    const result = await window.api.logoutOpenAI();
    if (result.error) throw new Error(result.error);
    logoutBtn.hidden = true;
    openaiLoginBtn.textContent = "Sign in";
    codexStatusEl.className = "codex-status";
    codexStatusEl.textContent = "Signed out of this app. Browser and Codex sessions are unchanged.";
    showModel(savedModel);
    openaiModelHint.textContent = "Sign in to load available models.";
  } catch (err) {
    showAuthError(err.message || "Could not sign out. Please retry.");
    retryModelsBtn.hidden = false;
  } finally { setAuthBusy(false); }
});

setInterval(async () => {
  try { refreshAccessibilityStatus((await window.api.getSettings()).accessibility); } catch {}
}, 2000);

// Observe content rather than the viewport so the window can shrink as well as grow.
let settingsResizeFrame;
const settingsContent = document.querySelector(".settings");
new ResizeObserver(() => {
  cancelAnimationFrame(settingsResizeFrame);
  settingsResizeFrame = requestAnimationFrame(() => {
    const style = getComputedStyle(document.body);
    const height = settingsContent.getBoundingClientRect().height
      + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
    window.api.resizeSettings(height);
  });
}).observe(settingsContent);

loadSettings();
