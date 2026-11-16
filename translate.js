const https = require("https");
const { buildTranslationPrompt } = require("./translation-prompt");
const { detectLanguage, resolveTargetLanguage } = require("./lang-detect");
const { createOAuth, createTokenStore, reLogin } = require("./oauth");
const { resolveModel } = require("./model-selection");
const CODEX_CLIENT_VERSION = "0.167.0";
let auth;
let catalog;
const getAccountMetadata = () => auth?.metadata() || {};
function configureAuth(options) { catalog = null; auth = createOAuth({ store: createTokenStore(options) }); }
const getCodexToken = () => auth.getToken();
const forceRefreshCodexToken = () => auth.getToken(true);
const loginOpenAI = options => { catalog = null; return auth.login(options); };
const cancelOpenAILogin = () => auth?.cancel();
const logoutOpenAI = () => { catalog = null; return auth.logout(); };

/**
 * List models available on the ChatGPT backend for the signed-in account.
 * Match the current Codex CLI version so the backend includes newer models.
 * Returns only models the account can pick from a menu (visibility "list").
 */
async function listOpenAIModels() {
  const token = await getCodexToken();
  if (!token) throw reLogin();
  const accountId = auth?.accountId();

  const body = await new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "chatgpt.com",
        path: `/backend-api/codex/models?client_version=${CODEX_CLIENT_VERSION}`,
        method: "GET",
        headers: {
          Authorization: "Bearer " + token,
          originator: "codex_cli_rs",
          ...(accountId ? { "ChatGPT-Account-ID": accountId } : {}),
        },
      },
      (res) => {
        let data = "";
        res.on("error", () => reject(new Error("Connection interrupted. Please retry.")));
        res.on("aborted", () => reject(new Error("Connection interrupted. Please retry.")));
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          if (res.statusCode !== 200) {
            return reject(new Error("Could not load models. Check your connection or sign in again."));
          }
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error("Failed to parse models response"));
          }
        });
      }
    );
    req.setTimeout(30000, () => req.destroy(new Error("Could not load models. Please retry.")));
    req.on("error", () => reject(new Error("Could not load models. Check your connection and retry.")));
    req.end();
  });

  const models = (body.models || [])
    .filter((m) => m.visibility === "list")
    .map((m) => ({ slug: m.slug, displayName: m.display_name || m.slug, description: m.description || "" }));
  catalog = { token, models };
  return models;
}

async function getTranslationModel(savedModel, explicitChoice = false) {
  const token = await getCodexToken();
  if (!token) throw reLogin();
  const models = catalog?.token === token ? catalog.models : await listOpenAIModels();
  if (!models.length) throw new Error("No models are available for this account.");
  return resolveModel(models, savedModel, explicitChoice);
}

/**
 * Translate text via ChatGPT backend (Responses API) with SSE streaming.
 * Uses app-owned, encrypted OAuth credentials.
 *
 * @param {string} text
 * @param {string} token - OAuth access token (JWT)
 * @param {string[]} [languagePair] - System preferred base language codes
 * @param {AbortSignal} [signal]
 * @param {(chunk: string) => void} [onChunk]
 * @param {string} [model] - Model ID on the ChatGPT backend
 */
async function translateOpenAI(text, token, languagePair, signal, onChunk, model, customPrompt) {
  const targetLang = resolveTargetLanguage(text, languagePair);
  if (signal?.aborted) throw new Error("Translation cancelled");
  const systemPrompt = buildTranslationPrompt(customPrompt, targetLang);

  model = model || await getTranslationModel();
  let retried = false;

  const doTranslate = async (key) => {
    if (signal?.aborted) throw new Error("Translation cancelled");
    const accountId = auth?.accountId();
    const body = JSON.stringify({
      model,
      instructions: systemPrompt,
      input: [{ role: "user", content: text }],
      store: false,
      stream: true,
    });

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "chatgpt.com",
          path: "/backend-api/codex/responses",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + key,
            ...(accountId ? { "ChatGPT-Account-ID": accountId } : {}),
            "Content-Length": Buffer.byteLength(body),
          },
        },
        (res) => {
          res.on("error", () => reject(new Error("Connection interrupted. Please retry.")));
          res.on("aborted", () => reject(new Error("Connection interrupted. Please retry.")));
          if (res.statusCode === 401) {
            let errData = "";
            res.on("data", (c) => (errData += c));
            res.on("end", () => {
              const err = reLogin();
              err.status = 401;
              reject(err);
            });
            return;
          }
          if (res.statusCode !== 200) {
            let errData = "";
            res.on("data", (c) => (errData += c));
            res.on("end", () => reject(new Error("ChatGPT could not translate this text. Please retry or check the selected model in Settings.")));
            return;
          }

          // Preserve multibyte Korean characters across network chunk boundaries.
          res.setEncoding("utf8");
          let fullText = "";
          let buffer = "";

          res.on("data", (chunk) => {
            if (signal?.aborted) {
              req.destroy();
              reject(new Error("Translation cancelled"));
              return;
            }

            buffer += chunk.toString();
            const lines = buffer.split("\n");
            buffer = lines.pop(); // keep incomplete line

            for (const line of lines) {
              if (!line.startsWith("data: ")) continue;
              try {
                const event = JSON.parse(line.slice(6));
                if (event.type === "response.output_text.delta" && event.delta) {
                  fullText += event.delta;
                  if (onChunk) onChunk(event.delta);
                }
              } catch { /* skip unparseable lines */ }
            }
          });

          res.on("end", () => {
            // Flush any trailing line left in the buffer (SSE event
            // without final newline would otherwise be dropped).
            if (buffer && buffer.startsWith("data: ")) {
              try {
                const event = JSON.parse(buffer.slice(6));
                if (event.type === "response.output_text.delta" && event.delta) {
                  fullText += event.delta;
                  if (onChunk) onChunk(event.delta);
                }
              } catch { /* ignore */ }
            }
            resolve({
              translation: fullText,
              detectedSource: detectLanguage(text),
              targetLang,
            });
          });
        }
      );

      const abort = () => { reject(new Error("Translation cancelled")); req.destroy(); };
      signal?.addEventListener("abort", abort, { once: true });
      req.on("close", () => signal?.removeEventListener("abort", abort));
      if (signal?.aborted) { abort(); return; }
      req.setTimeout(60000, () => req.destroy(new Error("Translation timed out")));

      req.on("error", (err) => {
        if (signal?.aborted) reject(new Error("Translation cancelled"));
        else reject(new Error("Connection interrupted. Check your internet connection and retry."));
      });
      req.write(body);
      req.end();
    });
  };

  try {
    return await doTranslate(token);
  } catch (err) {
    if (signal?.aborted) throw new Error("Translation cancelled");
    if (!retried && err?.status === 401) {
      retried = true;
      const newToken = await forceRefreshCodexToken();
      if (newToken) {
        try { return await doTranslate(newToken); }
        catch (retryError) {
          if (retryError.status === 401) { auth.logout(); throw reLogin(); }
          throw retryError;
        }
      }
      auth.logout();
      throw reLogin();
    }
    throw err;
  }
}

module.exports = { getAccountMetadata, getTranslationModel, CODEX_CLIENT_VERSION, configureAuth, cancelOpenAILogin, logoutOpenAI, translateOpenAI, getCodexToken, forceRefreshCodexToken, loginOpenAI, listOpenAIModels };
