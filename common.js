// 共享常量与工具函数：被 background / content / popup / options 共同引用。

const DEFAULTS = {
  enabled: false,
  mode: 'off', // 'legacy'（经典模式）| 'learning'（学习模式）| 'off'
  xArticleAutoTranslate: false, // 新安装默认关闭自动外发，用户可在弹窗或设置页显式开启
  autoFallbackToGoogle: false, // 默认不擅自切换数据接收方；用户显式开启后才允许对瞬时错误回退到 Google
  provider: 'google', // 默认 Google 翻译（免费、无需 Key）。可选 'deepseek' | 'openai' | 'custom'
  apiKey: '',
  baseUrl: 'https://translate.googleapis.com',
  model: '',
  targetLang: '简体中文',
  sourceLang: 'auto',
  showOriginal: true,
  showTranslation: true,
  fontSize: 21,
  originalColor: '#e8e8e8',
  translationColor: '#9a9a9a',
  backgroundOpacity: 0.97,
  bottomOffset: 8,
  settingsRev: 0
};

const VALID_MODES = ['legacy', 'learning', 'off'];
const VALID_PROVIDERS = ['google', 'deepseek', 'openai', 'custom'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// 预置引擎模板，方便一键切换 provider 时更新 baseUrl / model。
const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat'
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini'
  },
  google: {
    label: 'Google 翻译（免费，无需 Key）',
    baseUrl: 'https://translate.googleapis.com',
    model: ''
  },
  custom: {
    label: '自定义 (OpenAI 兼容)',
    baseUrl: '',
    model: ''
  }
};

// 常见目标语言（直接传给模型的自然语言名称，模型都能理解）。
const LANGUAGES = [
  '简体中文',
  '繁體中文',
  'English',
  '日本語',
  '한국어',
  'Español',
  'Français',
  'Deutsch',
  'Русский',
  'Português',
  'Italiano',
  'العربية',
  'हिन्दी',
  'ไทย',
  'Tiếng Việt',
  'Bahasa Indonesia'
];

function clampNumber(value, min, max, fallback) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeEndpointOrigin(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return null;
  let parsed;
  try {
    parsed = new URL(text);
  } catch (e) {
    return null;
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocalHttp) return null;
  if (parsed.username || parsed.password) return null;
  return parsed.origin;
}

function normalizeBaseUrl(rawUrl, provider) {
  if (provider !== 'custom') {
    return (PROVIDERS[provider] && PROVIDERS[provider].baseUrl) || DEFAULTS.baseUrl;
  }
  const text = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!text) return '';
  if (!normalizeEndpointOrigin(text)) return '';
  return text;
}

function sanitizeSettings(raw) {
  const stored = raw && typeof raw === 'object' ? raw : {};
  const merged = Object.assign({}, DEFAULTS, stored);

  if (!VALID_MODES.includes(merged.mode)) merged.mode = DEFAULTS.mode;
  if (!VALID_PROVIDERS.includes(merged.provider)) merged.provider = DEFAULTS.provider;
  merged.enabled = Boolean(merged.enabled) && merged.mode !== 'off';
  merged.xArticleAutoTranslate = stored.xArticleAutoTranslate === undefined
    ? DEFAULTS.xArticleAutoTranslate
    : Boolean(stored.xArticleAutoTranslate);
  merged.autoFallbackToGoogle = Boolean(stored.autoFallbackToGoogle);
  merged.showOriginal = stored.showOriginal === undefined ? DEFAULTS.showOriginal : Boolean(stored.showOriginal);
  merged.showTranslation = stored.showTranslation === undefined ? DEFAULTS.showTranslation : Boolean(stored.showTranslation);

  merged.targetLang = LANGUAGES.includes(merged.targetLang) ? merged.targetLang : DEFAULTS.targetLang;
  merged.sourceLang = (typeof merged.sourceLang === 'string' && merged.sourceLang.trim())
    ? merged.sourceLang.trim()
    : DEFAULTS.sourceLang;

  merged.apiKey = typeof merged.apiKey === 'string' ? merged.apiKey.trim() : '';
  merged.baseUrl = normalizeBaseUrl(merged.baseUrl, merged.provider);
  if (merged.provider !== 'custom') {
    const preset = PROVIDERS[merged.provider];
    merged.model = typeof merged.model === 'string' && merged.model.trim()
      ? merged.model.trim()
      : preset.model;
  } else {
    merged.model = typeof merged.model === 'string' ? merged.model.trim() : '';
  }

  merged.fontSize = Math.round(clampNumber(merged.fontSize, 14, 36, DEFAULTS.fontSize));
  merged.originalColor = HEX_COLOR_RE.test(merged.originalColor) ? merged.originalColor : DEFAULTS.originalColor;
  merged.translationColor = HEX_COLOR_RE.test(merged.translationColor) ? merged.translationColor : DEFAULTS.translationColor;
  merged.backgroundOpacity = clampNumber(merged.backgroundOpacity, 0, 1, DEFAULTS.backgroundOpacity);
  merged.bottomOffset = Math.round(clampNumber(merged.bottomOffset, 0, 200, DEFAULTS.bottomOffset));
  merged.settingsRev = Number.isSafeInteger(merged.settingsRev) && merged.settingsRev >= 0
    ? merged.settingsRev
    : 0;
  return merged;
}

function toPublicSettings(settings) {
  const safe = sanitizeSettings(settings);
  const { apiKey, ...pub } = safe;
  pub.hasApiKey = Boolean(apiKey);
  return pub;
}

let _saveChain = Promise.resolve();

async function getSettings() {
  const data = await chrome.storage.local.get('settings');
  const stored = data.settings || {};
  const merged = sanitizeSettings(stored);
  // 一次性迁移：升级经典模式默认字号与颜色样式（不再静默篡改用户首选引擎）。
  const STYLE_REV = 3;
  if ((stored.styleRev || 0) < STYLE_REV) {
    merged.fontSize = DEFAULTS.fontSize;
    merged.originalColor = DEFAULTS.originalColor;
    merged.translationColor = DEFAULTS.translationColor;
    merged.backgroundOpacity = DEFAULTS.backgroundOpacity;
    merged.bottomOffset = DEFAULTS.bottomOffset;
    merged.styleRev = STYLE_REV;
    merged.settingsRev = (Number.isSafeInteger(stored.settingsRev) ? stored.settingsRev : 0) + 1;
    await chrome.storage.local.set({ settings: merged });
  }
  return merged;
}

async function getPublicSettings() {
  return toPublicSettings(await getSettings());
}

function saveSettings(patch) {
  const run = _saveChain.then(async () => {
    const data = await chrome.storage.local.get('settings');
    const cur = sanitizeSettings(data.settings || {});
    const safePatch = patch && typeof patch === 'object' ? patch : {};
    const next = sanitizeSettings(Object.assign({}, cur, safePatch));
    next.styleRev = Math.max(cur.styleRev || 0, 3);
    next.settingsRev = cur.settingsRev + 1;
    await chrome.storage.local.set({ settings: next });
    return next;
  });
  _saveChain = run.catch(() => {});
  return run;
}
