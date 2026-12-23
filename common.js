// 共享常量与工具函数：被 background / content / popup / options 共同引用。

const DEFAULT_SYSTEM_PROMPT = [
  'You are a professional subtitle translator. Translate the user\'s subtitle text into {{targetLang}}.',
  'Preserve meaning, tone, and emphasis. Keep line breaks and punctuation natural.',
  'Keep computer science acronyms, technical proper nouns, code, CLI commands, API/library names, and product names in English (e.g., LLM, RAG, API, GPU, SDK, Transformer, token, prompt).'
].join('\n');

const DEFAULT_KEEP_TERMS = 'LLM, RAG, API, GPU, SDK, Transformer, token, prompt';
const MAX_SYSTEM_PROMPT_LENGTH = 4000;
const MAX_KEEP_TERMS_LENGTH = 1000;
const MAX_KEEP_TERMS_COUNT = 80;
const MIN_BATCH_SIZE = 4;
const MAX_BATCH_SIZE = 20;

const DEFAULTS = {
  enabled: false,
  mode: 'off', // 'legacy'（经典模式）| 'learning'（学习模式）| 'off'
  xArticleAutoTranslate: false, // 新安装默认关闭自动外发，用户可在弹窗或设置页显式开启
  autoFallbackToGoogle: false, // 默认不擅自切换数据接收方；用户显式开启后才允许对瞬时错误回退到 Google
  provider: 'google', // 默认 Google 翻译（免费、无需 Key）。可选 'deepseek' | 'openai' | 'custom'
  apiKey: '',
  apiKeys: {
    deepseek: '',
    openai: '',
    custom: ''
  },
  baseUrl: 'https://translate.googleapis.com',
  model: '',
  customBaseUrl: '',
  customModel: '',
  targetLang: '简体中文',
  sourceLang: 'auto',
  systemPrompt: '',
  keepTerms: DEFAULT_KEEP_TERMS,
  batchTranslateEnabled: true,
  batchSize: 10,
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
const PAID_PROVIDERS = ['deepseek', 'openai', 'custom'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

// 预置引擎模板，方便一键切换 provider 时更新 baseUrl / model。
const PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    requiresKey: true,
    billingTag: '按量计费',
    keyPlaceholder: 'sk-...',
    keyHint: '使用 DeepSeek 官方 API，按实际 Token 计费。',
    keyUrl: 'https://platform.deepseek.com/api_keys'
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4o-mini',
    requiresKey: true,
    billingTag: '按量计费',
    keyPlaceholder: 'sk-...',
    keyHint: '使用 OpenAI 官方 API，默认模型 gpt-4o-mini。',
    keyUrl: 'https://platform.openai.com/api-keys'
  },
  google: {
    label: 'Google 翻译（免费，无需 Key）',
    baseUrl: 'https://translate.googleapis.com',
    model: '',
    requiresKey: false,
    billingTag: '免费免密',
    keyPlaceholder: '',
    keyHint: '无需 API Key，开箱即用。',
    keyUrl: ''
  },
  custom: {
    label: '自定义 (OpenAI 兼容)',
    baseUrl: '',
    model: '',
    requiresKey: true,
    billingTag: '自定义接口',
    keyPlaceholder: '输入兼容接口的 API Key',
    keyHint: '支持任何兼容 OpenAI Chat Completions 的 HTTPS 或本地端点。',
    keyUrl: ''
  }
};

function isPaidProvider(provider) {
  return PAID_PROVIDERS.includes(provider);
}

function getProviderShortLabel(provider) {
  const preset = PROVIDERS[provider];
  return ((preset && preset.label) || provider || '').replace(/（.*）/, '');
}

function isPresetBaseUrl(rawUrl) {
  const normalized = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!normalized) return false;
  return Object.keys(PROVIDERS).some((key) => {
    if (key === 'custom') return false;
    const presetUrl = String(PROVIDERS[key].baseUrl || '').trim().replace(/\/+$/, '');
    return presetUrl && presetUrl === normalized;
  });
}

function normalizeApiKeys(rawKeys, fallbackProvider, fallbackKey) {
  const out = {};
  const src = rawKeys && typeof rawKeys === 'object' ? rawKeys : {};
  PAID_PROVIDERS.forEach((p) => {
    out[p] = typeof src[p] === 'string' ? src[p].trim() : '';
  });
  const legacyKey = typeof fallbackKey === 'string' ? fallbackKey.trim() : '';
  if (legacyKey && isPaidProvider(fallbackProvider) && !out[fallbackProvider]) {
    out[fallbackProvider] = legacyKey;
  }
  return out;
}

function hasProviderKey(settings, provider) {
  if (!isPaidProvider(provider)) return true;
  const src = settings && typeof settings === 'object' ? settings : {};
  if (src.apiKeys && typeof src.apiKeys === 'object' && typeof src.apiKeys[provider] === 'string') {
    return Boolean(src.apiKeys[provider].trim());
  }
  if (src.configuredProviders && typeof src.configuredProviders === 'object' && typeof src.configuredProviders[provider] === 'boolean') {
    return src.configuredProviders[provider];
  }
  if (src.provider === provider) {
    if (typeof src.apiKey === 'string') return Boolean(src.apiKey.trim());
    if (typeof src.hasApiKey === 'boolean') return src.hasApiKey;
  }
  return false;
}

function parseKeepTerms(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const parts = raw.split(/[,，;；\r\n]+/);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const term = part.trim().slice(0, 64).trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(term);
    if (out.length >= MAX_KEEP_TERMS_COUNT) break;
  }
  return out;
}

function normalizeKeepTermsText(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().slice(0, MAX_KEEP_TERMS_LENGTH);
}

function shortStableHash(text) {
  const input = String(text || '');
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function getPromptCacheTag(settings) {
  const src = settings && typeof settings === 'object' ? settings : {};
  const normPrompt = typeof src.systemPrompt === 'string' ? src.systemPrompt.trim() : '';
  const normTerms = parseKeepTerms(src.keepTerms === undefined ? DEFAULT_KEEP_TERMS : src.keepTerms).join('\n');
  const defaultTerms = parseKeepTerms(DEFAULT_KEEP_TERMS).join('\n');
  if (normPrompt === '' && normTerms.toLowerCase() === defaultTerms.toLowerCase()) {
    return '';
  }
  return 'p' + shortStableHash(normPrompt + '\n---\n' + normTerms);
}

function buildEffectiveSystemPrompt(settings, options) {
  const src = settings && typeof settings === 'object' ? settings : {};
  const opts = options && typeof options === 'object' ? options : {};
  const mode = opts.mode === 'batch' ? 'batch' : 'single';
  const targetLang = src.targetLang || DEFAULTS.targetLang;
  const customPrompt = typeof src.systemPrompt === 'string' ? src.systemPrompt.trim() : '';
  const template = customPrompt || DEFAULT_SYSTEM_PROMPT;
  let prompt = template.includes('{{targetLang}}')
    ? template.split('{{targetLang}}').join(targetLang)
    : `${template}\nTarget language: ${targetLang}.`;
  const terms = parseKeepTerms(src.keepTerms === undefined ? DEFAULT_KEEP_TERMS : src.keepTerms);
  if (terms.length > 0) {
    prompt += `\nKeep these terms untranslated in their original form (do not translate or expand them): ${terms.join(', ')}.`;
  }
  if (mode === 'batch') {
    prompt += '\nTranslate ONLY the entries inside "items". Use "title" and "context" strictly for reference; do NOT translate or include them in the output. Preserve each item\'s exact "id". Return ONLY a valid JSON object: {"translations":[{"id":<id>,"text":"<translation>"}]} with no markdown fences, no explanations, and no extra text.';
  } else {
    prompt += '\nReturn ONLY the translated text with no quotes, no explanations, and no notes.';
  }
  return prompt;
}

function protectKeepTerms(text, keepTerms) {
  const input = typeof text === 'string' ? text : String(text || '');
  if (!input || /ZZ\s*TK\s*\d+\s*ZZ/i.test(input)) {
    return { text: input, tokens: [] };
  }
  const rawTerms = Array.isArray(keepTerms)
    ? keepTerms.filter((t) => typeof t === 'string' && t.trim()).map((t) => t.trim())
    : parseKeepTerms(keepTerms);
  if (rawTerms.length === 0) {
    return { text: input, tokens: [] };
  }
  const unique = [];
  const seen = new Set();
  for (const term of rawTerms) {
    const cleaned = term.slice(0, 64).trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(cleaned);
    if (unique.length >= MAX_KEEP_TERMS_COUNT) break;
  }
  unique.sort((a, b) => b.length - a.length);
  if (unique.length === 0) {
    return { text: input, tokens: [] };
  }
  const patterns = unique.map((term) => {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = /^[A-Za-z0-9_]/.test(term) ? '(?<![A-Za-z0-9_])' : '';
    const suffix = /[A-Za-z0-9_]$/.test(term) ? '(?![A-Za-z0-9_])' : '';
    return `${prefix}${escaped}${suffix}`;
  });
  const regex = new RegExp(patterns.join('|'), 'gi');
  const tokens = [];
  const protectedText = input.replace(regex, (match) => {
    const idx = tokens.length;
    tokens.push(match);
    return `ZZTK${idx}ZZ`;
  });
  return { text: protectedText, tokens };
}

function restoreKeepTerms(text, tokens) {
  const input = typeof text === 'string' ? text : String(text || '');
  if (!Array.isArray(tokens) || tokens.length === 0) return input;
  return input.replace(/ZZ\s*TK\s*(\d+)\s*ZZ/gi, (match, indexStr) => {
    const idx = Number(indexStr);
    if (!Number.isInteger(idx) || idx < 0 || idx >= tokens.length) return match;
    return tokens[idx];
  });
}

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
  merged.systemPrompt = typeof merged.systemPrompt === 'string'
    ? merged.systemPrompt.trim().slice(0, MAX_SYSTEM_PROMPT_LENGTH)
    : '';
  merged.keepTerms = stored.keepTerms === undefined
    ? DEFAULT_KEEP_TERMS
    : normalizeKeepTermsText(stored.keepTerms);
  merged.batchTranslateEnabled = stored.batchTranslateEnabled === undefined
    ? DEFAULTS.batchTranslateEnabled
    : Boolean(stored.batchTranslateEnabled);
  merged.batchSize = Math.round(clampNumber(merged.batchSize, MIN_BATCH_SIZE, MAX_BATCH_SIZE, DEFAULTS.batchSize));

  const rawApiKey = typeof stored.apiKey === 'string' ? stored.apiKey.trim() : '';
  merged.apiKeys = normalizeApiKeys(stored.apiKeys, merged.provider, rawApiKey);
  merged.apiKey = isPaidProvider(merged.provider) ? merged.apiKeys[merged.provider] : '';
  merged.customBaseUrl = normalizeBaseUrl(stored.customBaseUrl, 'custom');
  merged.customModel = typeof stored.customModel === 'string' ? stored.customModel.trim() : '';
  merged.baseUrl = normalizeBaseUrl(merged.baseUrl, merged.provider);
  if (merged.provider !== 'custom') {
    const preset = PROVIDERS[merged.provider];
    merged.model = typeof merged.model === 'string' && merged.model.trim()
      ? merged.model.trim()
      : preset.model;
  } else {
    merged.model = typeof merged.model === 'string' ? merged.model.trim() : '';
    if (!merged.customBaseUrl && merged.baseUrl && !isPresetBaseUrl(merged.baseUrl)) {
      merged.customBaseUrl = merged.baseUrl;
    }
    if (!merged.customModel && merged.model) {
      merged.customModel = merged.model;
    }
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
  const { apiKey, apiKeys, systemPrompt, keepTerms, ...pub } = safe;
  pub.hasApiKey = isPaidProvider(safe.provider) ? Boolean(apiKey) : false;
  pub.promptCacheTag = getPromptCacheTag(safe);
  pub.configuredProviders = {};
  PAID_PROVIDERS.forEach((p) => {
    pub.configuredProviders[p] = Boolean(apiKeys && apiKeys[p]);
  });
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
    const run = _saveChain.then(async () => {
      const latestData = await chrome.storage.local.get('settings');
      const latest = latestData.settings || {};
      const latestMerged = sanitizeSettings(latest);
      if ((latest.styleRev || 0) < STYLE_REV) {
        latestMerged.fontSize = DEFAULTS.fontSize;
        latestMerged.originalColor = DEFAULTS.originalColor;
        latestMerged.translationColor = DEFAULTS.translationColor;
        latestMerged.backgroundOpacity = DEFAULTS.backgroundOpacity;
        latestMerged.bottomOffset = DEFAULTS.bottomOffset;
        latestMerged.styleRev = STYLE_REV;
        latestMerged.settingsRev = (Number.isSafeInteger(latest.settingsRev) ? latest.settingsRev : 0) + 1;
        await chrome.storage.local.set({ settings: latestMerged });
      }
      return latestMerged;
    });
    _saveChain = run.catch(() => {});
    return run;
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
    const targetProvider = VALID_PROVIDERS.includes(safePatch.provider)
      ? safePatch.provider
      : cur.provider;
    const mergedKeys = Object.assign({}, cur.apiKeys);
    if (safePatch.apiKeys && typeof safePatch.apiKeys === 'object') {
      PAID_PROVIDERS.forEach((p) => {
        if (typeof safePatch.apiKeys[p] === 'string') {
          mergedKeys[p] = safePatch.apiKeys[p].trim();
        }
      });
    }
    if (Object.prototype.hasOwnProperty.call(safePatch, 'apiKey') && isPaidProvider(targetProvider)) {
      mergedKeys[targetProvider] = typeof safePatch.apiKey === 'string' ? safePatch.apiKey.trim() : '';
    }
    const nextInput = Object.assign({}, cur, safePatch, { apiKeys: mergedKeys });
    if (!Object.prototype.hasOwnProperty.call(safePatch, 'apiKey')) {
      nextInput.apiKey = isPaidProvider(targetProvider) ? mergedKeys[targetProvider] : '';
    }
    if (targetProvider === 'custom' && cur.provider !== 'custom' && !Object.prototype.hasOwnProperty.call(safePatch, 'baseUrl')) {
      nextInput.baseUrl = cur.customBaseUrl || '';
      if (!Object.prototype.hasOwnProperty.call(safePatch, 'model')) {
        nextInput.model = cur.customModel || '';
      }
    }
    if (targetProvider === 'custom') {
      if (Object.prototype.hasOwnProperty.call(safePatch, 'baseUrl')) {
        nextInput.customBaseUrl = normalizeBaseUrl(safePatch.baseUrl, 'custom');
      }
      if (Object.prototype.hasOwnProperty.call(safePatch, 'model')) {
        nextInput.customModel = typeof safePatch.model === 'string' ? safePatch.model.trim() : '';
      }
    }
    const next = sanitizeSettings(nextInput);
    next.styleRev = Math.max(cur.styleRev || 0, 3);
    next.settingsRev = cur.settingsRev + 1;
    await chrome.storage.local.set({ settings: next });
    return next;
  });
  _saveChain = run.catch(() => {});
  return run;
}
