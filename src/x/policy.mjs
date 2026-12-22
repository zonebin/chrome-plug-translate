import { normalizeSourceText } from "./version.mjs";

export function legacyEnglishTextPredicate(text) {
  const value = normalizeSourceText(text);
  if (value.length < 8) return false;
  const latinCharacters = value.match(/[A-Za-z]/g)?.length ?? 0;
  if (latinCharacters / value.length < 0.7) return false;
  if (value.split(/\s+/).filter(Boolean).length < 5) return false;
  return !/[\u3400-\u4DBF\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/.test(value);
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${name} must be a positive integer`);
  }
  return value;
}

export function createXTranslationPolicy({
  maxConcurrent,
  maxSourceLength,
  maxTranslationLength,
  shouldTranslate = legacyEnglishTextPredicate
}) {
  if (typeof shouldTranslate !== "function") {
    throw new TypeError("shouldTranslate must be a function");
  }
  return Object.freeze({
    maxConcurrent: positiveInteger(maxConcurrent, "maxConcurrent"),
    maxSourceLength: positiveInteger(maxSourceLength, "maxSourceLength"),
    maxTranslationLength: positiveInteger(maxTranslationLength, "maxTranslationLength"),
    shouldTranslate
  });
}
