// ─── Centralized Language Detection ──────────────────────────────────────────
//
// Single source of truth for language detection and auto-target selection.
// Used by translate.js, translate-local.js, and (indirectly) popup.js via IPC.

const LANGUAGES = {
  en: "English",
  es: "Spanish",
  ru: "Russian",
  ko: "Korean",
  ja: "Japanese",
  zh: "Chinese",
};

/**
 * Detect the most likely language of the given text.
 * Returns a base language code or "other".
 */
function detectLanguage(text) {
  text = String(text || '').normalize('NFC')
    .replace(/```[\s\S]*?```|`[^`]*`/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[a-z]+/gi, ' ')
    .replace(/\b[a-zA-Z_$][\w$]*(?:[._][\w$]+)+\b/g, ' ');
  const letters = (text.match(/\p{L}/gu) || []);
  if (letters.length === 0) return "en";

  // Hangul syllables and Jamo → Korean
  const hangulCount = (text.match(/\p{Script=Hangul}/gu) || []).length;
  // Korean syllables carry more information per character than Latin letters.
  // A 30% threshold tolerates English technical terms in Korean prose.
  if (hangulCount / letters.length >= 0.3) return "ko";

  // Cyrillic → Russian
  const cyrillicCount = (text.match(/[\u0400-\u04FF]/g) || []).length;
  if (cyrillicCount / letters.length > 0.5) return "ru";

  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) return "ja";
  const hanCount = (text.match(/\p{Script=Han}/gu) || []).length;
  if (hanCount / letters.length > 0.5) return "zh";

  // Other non-Latin scripts must not be mistaken for English.
  const latinCount = (text.match(/\p{Script=Latin}/gu) || []).length;
  if (latinCount + hangulCount < letters.length / 2) return "other";

  // Spanish indicators: ñ, accented vowels, ¿, ¡
  const spanishChars = (text.match(/[ñÑáéíóúüÁÉÍÓÚÜ¿¡]/g) || []).length;
  if (spanishChars >= 2) return "es";

  // Common Spanish function words (checked only for Latin-script text)
  const lowerText = text.toLowerCase();
  const spanishWords =
    /\b(el|los|las|del|por|para|con|una|uno|como|más|pero|que|esta|fue|hay|puede|todos|así|entre|cuando|muy|sin|sobre|después|tiene|desde|están|donde|antes|esos?|estas?|aunque|cada|hacia|porque|alguna?|entonces|ahora|durante|siempre|además|mejor|hacer|también|nuevo|otro)\b/g;
  const spanishHits = (lowerText.match(spanishWords) || []).length;
  const wordCount = text.split(/\s+/).filter(Boolean).length;
  if (wordCount >= 3 && spanishHits / wordCount > 0.15) return "es";

  return "en";
}

// Deduplicate regional variants while preserving the Mac's preference order.
function systemLanguagePair(preferred = []) {
  const languages = [];
  for (const tag of Array.isArray(preferred) ? preferred : []) {
    try {
      const base = new Intl.Locale(tag).language;
      if (base !== 'und' && !languages.includes(base)) languages.push(base);
    } catch { /* Ignore invalid locale tags. */ }
    if (languages.length === 2) return languages;
  }
  return ['en', 'ko'];
}

function languageName(code) {
  return LANGUAGES[code] || new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
}

function resolveTargetLanguage(text, preferred) {
  const pair = systemLanguagePair(preferred);
  const source = detectLanguage(text);
  return languageName(pair.find(language => language !== source));
}

function autoTargetLang(text, preferred) {
  const source = detectLanguage(text);
  return systemLanguagePair(preferred).find(language => language !== source);
}
module.exports = { detectLanguage, autoTargetLang, resolveTargetLanguage, systemLanguagePair, languageName, LANGUAGES };
