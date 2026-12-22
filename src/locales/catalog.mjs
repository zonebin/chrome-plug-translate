const ENGLISH_MESSAGES = Object.freeze({
  "common.cancel": "Cancel",
  "common.close": "Close",
  "common.loading": "Loading",
  "common.retry": "Retry",
  "common.translating": "Translating",
  "menu.label": "Actions",
  "menu.open": "Open actions",
  "field.required": "This field is required.",
  "field.invalid": "Enter a valid value.",
  "status.updated": "Updated.",
  "status.failed": "Something went wrong.",
  "x.translation.failed": "Translation failed for this paragraph.",
  "x.translation.retry": "Retry this paragraph",
  "x.translation.pending": "Waiting to translate",
  "x.translation.running": "Translating paragraph",
  "x.translation.unavailable": "Translation is unavailable because the article structure could not be read."
});

const CHINESE_MESSAGES = Object.freeze({
  "common.cancel": "取消",
  "common.close": "关闭",
  "common.loading": "正在加载",
  "common.retry": "重试",
  "common.translating": "正在翻译",
  "menu.label": "操作",
  "menu.open": "打开操作菜单",
  "field.required": "此字段为必填项。",
  "field.invalid": "请输入有效值。",
  "status.updated": "已更新。",
  "status.failed": "出了点问题。",
  "x.translation.failed": "此段落翻译失败。",
  "x.translation.retry": "重试此段落",
  "x.translation.pending": "等待翻译",
  "x.translation.running": "正在翻译段落",
  "x.translation.unavailable": "文章结构无法读取，暂时无法翻译。"
});

export const MESSAGE_CATALOGS = Object.freeze({
  en: ENGLISH_MESSAGES,
  zh: CHINESE_MESSAGES
});

export const SUPPORTED_LOCALES = Object.freeze(Object.keys(MESSAGE_CATALOGS));

const RTL_LANGUAGE_CODES = new Set([
  "ar",
  "arc",
  "ckb",
  "dv",
  "fa",
  "he",
  "iw",
  "ks",
  "ku",
  "ps",
  "sd",
  "ug",
  "ur",
  "yi"
]);

function languageBase(locale) {
  if (typeof locale !== "string") return "";
  const normalized = locale.trim().replaceAll("_", "-").toLowerCase();
  return normalized.split("-")[0] ?? "";
}

export function resolveUiLocale(locale, fallbackLocale = "en") {
  const supported = (value) => SUPPORTED_LOCALES.includes(languageBase(value));
  if (supported(locale)) return languageBase(locale);
  if (supported(fallbackLocale)) return languageBase(fallbackLocale);
  return "en";
}

export function directionForLanguage(language, fallback = "ltr") {
  const base = languageBase(language);
  if (RTL_LANGUAGE_CODES.has(base)) return "rtl";
  if (SUPPORTED_LOCALES.includes(base) || /^[a-z]{2,3}$/.test(base)) return "ltr";
  return fallback === "rtl" ? "rtl" : "ltr";
}

export function interpolate(message, values = {}) {
  if (typeof message !== "string") return "";
  return message.replaceAll(/\{([a-zA-Z][\w.-]*)\}/g, (_match, name) => {
    const value = values?.[name];
    return value === undefined || value === null ? "" : String(value);
  });
}

function catalogFor(locale) {
  return MESSAGE_CATALOGS[resolveUiLocale(locale)];
}

export function formatMessage(locale, key, values = {}, fallbackLocale = "en") {
  const selected = catalogFor(locale);
  const fallback = catalogFor(fallbackLocale);
  const template = selected[key] ?? fallback[key] ?? key;
  return interpolate(template, values);
}

export function createTranslator(requestedLocale, options = {}) {
  const fallbackLocale = resolveUiLocale(options.fallbackLocale ?? "en");
  const locale = resolveUiLocale(requestedLocale, fallbackLocale);

  function translate(key, values = {}) {
    return formatMessage(locale, key, values, fallbackLocale);
  }

  Object.defineProperties(translate, {
    locale: { value: locale, enumerable: true },
    requestedLocale: { value: String(requestedLocale ?? ""), enumerable: true },
    fallbackLocale: { value: fallbackLocale, enumerable: true },
    direction: { value: directionForLanguage(locale), enumerable: true },
    usesFallback: { value: languageBase(requestedLocale) !== locale, enumerable: true }
  });

  return translate;
}

export function applyElementLanguage(element, language, text) {
  if (!element) throw new TypeError("An element is required");
  const normalized = typeof language === "string" ? language.trim() : "";
  const locale = normalized || "en";
  element.setAttribute("lang", locale);
  element.setAttribute("dir", directionForLanguage(locale));
  if (text !== undefined) {
    element.textContent = String(text ?? "");
  }
  return element;
}

export function assertCatalogParity(catalogs = MESSAGE_CATALOGS) {
  const entries = Object.entries(catalogs);
  if (!entries.length) return true;
  const referenceKeys = Object.keys(entries[0][1]).sort();
  for (const [locale, catalog] of entries.slice(1)) {
    const keys = Object.keys(catalog).sort();
    if (keys.length !== referenceKeys.length || keys.some((key, index) => key !== referenceKeys[index])) {
      throw new Error(`Message catalog "${locale}" does not match the reference catalog`);
    }
  }
  return true;
}
