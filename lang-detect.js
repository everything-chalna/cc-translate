// ─── Centralized Language Detection ──────────────────────────────────────────
//
// Single source of truth for language detection and auto-target selection.
// Used by translate.js, translate-local.js, and (indirectly) popup.js via IPC.

const LANGUAGES = {
  en: "English",
  es: "Spanish",
  ru: "Russian",
  ko: "Korean",
};

/**
 * Detect the most likely language of the given text.
 * Returns "ru", "es", "ko", "en", or "other".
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

  // Non-Latin scripts are non-Korean, but must not be mistaken for English
  // when an explicit English target is requested.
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

/**
 * Pick the best target language given source text and user's default target.
 * If the detected source matches the target, returns a sensible alternative.
 */
function resolveTargetLanguage(text, target = "Auto") {
  const source = detectLanguage(text);
  const value = target.trim().toLowerCase();
  if (['auto', '자동'].includes(value)) return source === 'ko' ? 'English' : 'Korean';
  if (['en', 'english', '영어'].includes(value)) return source === 'en' ? 'Korean' : 'English';
  if (['ko', 'korean', '한국어'].includes(value)) return source === 'ko' ? 'English' : 'Korean';
  return target;
}

function autoTargetLang(text, defaultTarget = 'auto') {
  const target = resolveTargetLanguage(text, defaultTarget);
  return ({ English: 'en', Korean: 'ko' })[target] || target;
}
module.exports = { detectLanguage, autoTargetLang, resolveTargetLanguage, LANGUAGES };
