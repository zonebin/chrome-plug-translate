// background.js — MV3 service worker。
// 职责：独占翻译调用与凭据读取，实施超时、有限重试、全局并发上限、
// 显式降级披露与自定义主机按源授权校验。

importScripts('common.js');

const REQUEST_TIMEOUT_MS = 15000;
const MAX_RETRY_ATTEMPTS = 2; // 失败后最多重试 2 次（总计 3 次）
const BASE_RETRY_DELAY_MS = 600;
const MAX_RETRY_DELAY_MS = 10000;
const MAX_GLOBAL_CONCURRENCY = 4;
const MAX_TEXT_LENGTH = 16000;
const MAX_RESPONSE_TEXT_LENGTH = 131072;

// 目标语言名 → Google 翻译语言代码（tl 参数）
const LANG_CODE_MAP = {
  '简体中文': 'zh-CN',
  '繁體中文': 'zh-TW',
  'English': 'en',
  '日本語': 'ja',
  '한국어': 'ko',
  'Español': 'es',
  'Français': 'fr',
  'Deutsch': 'de',
  'Русский': 'ru',
  'Português': 'pt',
  'Italiano': 'it',
  'العربية': 'ar',
  'हिन्दी': 'hi',
  'ไทย': 'th',
  'Tiếng Việt': 'vi',
  'Bahasa Indonesia': 'id'
};

function langToCode(lang) {
  return LANG_CODE_MAP[lang] || 'zh-CN';
}

// 简单全局并发队列（字幕与 X 文章共享上限）
let _activeRequests = 0;
const _waitQueue = [];

function runWithConcurrency(fn) {
  return new Promise((resolve, reject) => {
    const start = () => {
      _activeRequests += 1;
      Promise.resolve()
        .then(fn)
        .then(resolve, reject)
        .finally(() => {
          _activeRequests -= 1;
          const next = _waitQueue.shift();
          if (next) next();
        });
    };
    if (_activeRequests < MAX_GLOBAL_CONCURRENCY) {
      start();
    } else {
      _waitQueue.push(start);
    }
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return null;
  const seconds = Number(headerVal);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.round(seconds * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(MAX_RETRY_DELAY_MS, Math.max(0, dateMs - Date.now()));
  }
  return null;
}

class TranslationError extends Error {
  constructor(message, category, httpStatus = null, retryAfterMs = null) {
    super(message);
    this.name = 'TranslationError';
    this.category = category; // 'retryable' | 'rate-limited' | 'authentication' | 'configuration' | 'invalid-response' | 'cancelled' | 'non-retryable'
    this.httpStatus = httpStatus;
    this.retryAfterMs = retryAfterMs;
  }
}

function classifyHttpStatus(status, retryAfterMs) {
  if (status === 429) return { category: 'rate-limited', retryAfterMs };
  if (status === 401 || status === 402 || status === 403) return { category: 'authentication', retryAfterMs: null };
  if (status === 408 || (status >= 500 && status <= 599)) return { category: 'retryable', retryAfterMs };
  if (status === 400 || status === 404 || status === 422) return { category: 'non-retryable', retryAfterMs: null };
  return { category: 'non-retryable', retryAfterMs: null };
}

async function fetchWithTimeout(url, options, timeoutMs = REQUEST_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, Object.assign({}, options, { signal: controller.signal }));
  } catch (e) {
    if (e && e.name === 'AbortError') {
      throw new TranslationError('翻译请求超时', 'retryable');
    }
    throw new TranslationError('翻译网络请求失败: ' + (e && e.message || e), 'retryable');
  } finally {
    clearTimeout(timer);
  }
}

async function executeWithRetry(fn) {
  let attempt = 0;
  while (true) {
    try {
      return await fn();
    } catch (err) {
      const te = err instanceof TranslationError
        ? err
        : new TranslationError(String(err && err.message || err), 'non-retryable');
      const retryable = te.category === 'retryable' || te.category === 'rate-limited';
      if (!retryable || attempt >= MAX_RETRY_ATTEMPTS) throw te;
      const delay = te.retryAfterMs != null
        ? te.retryAfterMs
        : Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * Math.pow(2, attempt));
      attempt += 1;
      await sleep(delay);
    }
  }
}

async function ensureCustomOriginAuthorized(baseUrl) {
  const origin = normalizeEndpointOrigin(baseUrl);
  if (!origin) {
    throw new TranslationError('自定义 API 地址无效（仅允许 HTTPS 或 localhost/127.0.0.1 HTTP）', 'configuration');
  }
  const originPattern = origin + '/*';
  const granted = await chrome.permissions.contains({ origins: [originPattern] });
  if (!granted) {
    throw new TranslationError('自定义 API 域名未获授权，请在设置页保存或测试以授予权限: ' + origin, 'configuration');
  }
  return origin;
}

function scrubSecret(text, secret) {
  let out = String(text || '');
  const key = typeof secret === 'string' ? secret.trim() : '';
  if (key && out.includes(key)) {
    out = out.split(key).join('[redacted]');
  }
  return out;
}

function formatHttpErrorSummary(status, errText, secret, isModelsEndpoint) {
  const cleaned = scrubSecret(errText, secret).slice(0, 200);
  let hint = '';
  if (status === 401) hint = 'API Key 无效或已过期';
  else if (status === 402) hint = '账户余额不足或需开通计费';
  else if (status === 403) hint = '无权限访问该接口';
  else if (status === 404 && isModelsEndpoint) hint = '接口不支持 /models 列表';
  else if (status === 429) hint = '请求过于频繁或额度不足';
  if (hint) {
    return cleaned ? `${hint} (HTTP ${status}): ${cleaned}` : `${hint} (HTTP ${status})`;
  }
  return `翻译接口错误 ${status}${cleaned ? ': ' + cleaned : ''}`;
}

function extractModelIds(data) {
  const rawList = Array.isArray(data)
    ? data
    : (data && typeof data === 'object' && Array.isArray(data.data) ? data.data : null);
  if (!rawList) return [];
  const seen = new Set();
  const ids = [];
  for (const item of rawList) {
    const id = typeof item === 'string'
      ? item.trim()
      : (item && typeof item === 'object' && typeof item.id === 'string' ? item.id.trim() : '');
    if (!id || id.length > 128 || /[\u0000-\u001f\u007f]/.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
    if (ids.length >= 300) break;
  }
  ids.sort((a, b) => a.localeCompare(b));
  return ids;
}

async function listModelsViaOpenAICompatible(settings) {
  if (!isPaidProvider(settings.provider)) {
    throw new TranslationError('Google 翻译无需 API Key，不支持获取模型列表', 'configuration');
  }
  const preset = PROVIDERS[settings.provider] || PROVIDERS.custom;
  const baseUrl = (settings.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) throw new TranslationError('未配置 API Base URL', 'configuration');
  if (!settings.apiKey) throw new TranslationError('请先填写 API Key', 'configuration');

  if (settings.provider === 'custom') {
    await ensureCustomOriginAuthorized(baseUrl);
  }

  const endpoint = baseUrl + '/models';
  const resp = await fetchWithTimeout(endpoint, {
    method: 'GET',
    headers: {
      'Authorization': 'Bearer ' + settings.apiKey
    }
  });

  if (!resp.ok) {
    const errText = (await resp.text().catch(() => '')).slice(0, 200);
    const cls = classifyHttpStatus(resp.status, parseRetryAfterMs(resp.headers.get('retry-after')));
    throw new TranslationError(
      formatHttpErrorSummary(resp.status, errText, settings.apiKey, true),
      cls.category,
      resp.status,
      cls.retryAfterMs
    );
  }

  const raw = await resp.text();
  if (raw.length > MAX_RESPONSE_TEXT_LENGTH * 8) {
    throw new TranslationError('模型列表响应超出大小限制', 'invalid-response');
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new TranslationError('模型列表接口返回非合法 JSON', 'invalid-response');
  }
  const models = extractModelIds(data);
  if (models.length === 0) {
    throw new TranslationError('未从接口解析到可用模型列表', 'invalid-response');
  }
  return {
    provider: settings.provider,
    models
  };
}

function resolveDraftSettings(current, draftInput) {
  const input = draftInput && typeof draftInput === 'object' ? draftInput : {};
  const targetProvider = VALID_PROVIDERS.includes(input.provider)
    ? input.provider
    : current.provider;
  const hasExplicitKey = Object.prototype.hasOwnProperty.call(input, 'apiKey');
  const nextApiKeys = Object.assign({}, current.apiKeys);
  if (hasExplicitKey && isPaidProvider(targetProvider)) {
    nextApiKeys[targetProvider] = typeof input.apiKey === 'string'
      ? input.apiKey.trim()
      : '';
  }
  const resolvedKey = isPaidProvider(targetProvider)
    ? (hasExplicitKey
        ? nextApiKeys[targetProvider]
        : (current.apiKeys && current.apiKeys[targetProvider]) || '')
    : '';
  return sanitizeSettings(Object.assign({}, current, input, {
    provider: targetProvider,
    apiKeys: nextApiKeys,
    apiKey: resolvedKey
  }));
}

// Google 翻译（免费，无需 Key）。返回翻译文本。
async function translateViaGoogle(text, targetLang, keepTerms) {
  const protectedResult = protectKeepTerms(text, keepTerms);
  const tl = langToCode(targetLang);
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' +
    encodeURIComponent(tl) + '&dt=t&q=' + encodeURIComponent(protectedResult.text);
  const resp = await fetchWithTimeout(url, { method: 'GET' });
  if (!resp.ok) {
    const cls = classifyHttpStatus(resp.status, parseRetryAfterMs(resp.headers.get('retry-after')));
    throw new TranslationError('Google 翻译请求失败 ' + resp.status, cls.category, resp.status, cls.retryAfterMs);
  }
  const raw = await resp.text();
  if (raw.length > MAX_RESPONSE_TEXT_LENGTH * 4) {
    throw new TranslationError('Google 翻译响应超出大小限制', 'invalid-response');
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new TranslationError('Google 翻译返回非合法 JSON', 'invalid-response');
  }
  let out = '';
  if (Array.isArray(data) && Array.isArray(data[0])) {
    for (const seg of data[0]) {
      if (seg && seg[0]) out += seg[0];
    }
  }
  const trimmed = restoreKeepTerms(out.trim(), protectedResult.tokens).trim();
  if (!trimmed) throw new TranslationError('Google 翻译返回为空', 'invalid-response');
  if (trimmed.length > MAX_RESPONSE_TEXT_LENGTH) {
    throw new TranslationError('Google 翻译返回文本超出长度限制', 'invalid-response');
  }
  return trimmed;
}

async function callOpenAICompatibleChat(messages, settings) {
  const preset = PROVIDERS[settings.provider] || PROVIDERS.custom;
  const baseUrl = (settings.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) throw new TranslationError('未配置 API Base URL', 'configuration');
  if (!settings.apiKey) throw new TranslationError('请先在设置页填写 API Key', 'configuration');

  if (settings.provider === 'custom') {
    await ensureCustomOriginAuthorized(baseUrl);
  }

  const endpoint = baseUrl + '/chat/completions';
  const model = settings.model || preset.model;
  if (!model) throw new TranslationError('未配置模型名称', 'configuration');

  const body = {
    model,
    temperature: 0.2,
    messages
  };

  const resp = await fetchWithTimeout(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + settings.apiKey
    },
    body: JSON.stringify(body)
  });

  if (!resp.ok) {
    const errText = (await resp.text().catch(() => '')).slice(0, 200);
    const cls = classifyHttpStatus(resp.status, parseRetryAfterMs(resp.headers.get('retry-after')));
    throw new TranslationError(
      formatHttpErrorSummary(resp.status, errText, settings.apiKey, false),
      cls.category,
      resp.status,
      cls.retryAfterMs
    );
  }

  const raw = await resp.text();
  if (raw.length > MAX_RESPONSE_TEXT_LENGTH * 8) {
    throw new TranslationError('翻译接口响应超出大小限制', 'invalid-response');
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new TranslationError('翻译接口返回非合法 JSON', 'invalid-response');
  }
  const content = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;
  if (!content) throw new TranslationError('翻译接口返回格式异常', 'invalid-response');
  const trimmed = String(content).trim();
  if (!trimmed) throw new TranslationError('翻译接口返回为空', 'invalid-response');
  if (trimmed.length > MAX_RESPONSE_TEXT_LENGTH) {
    throw new TranslationError('翻译接口返回文本超出长度限制', 'invalid-response');
  }
  return trimmed;
}

async function translateViaOpenAICompatible(text, settings) {
  const system = buildEffectiveSystemPrompt(settings, { mode: 'single' });
  return callOpenAICompatibleChat([
    { role: 'system', content: system },
    { role: 'user', content: text }
  ], settings);
}

function normalizeBatchContext(rawContext) {
  if (!rawContext || typeof rawContext !== 'object') return {};
  const out = {};
  if (typeof rawContext.title === 'string') {
    const title = rawContext.title.trim().slice(0, 200);
    if (title) out.title = title;
  }
  const rawList = Array.isArray(rawContext.preceding)
    ? rawContext.preceding
    : (Array.isArray(rawContext.context) ? rawContext.context : null);
  if (rawList) {
    const list = [];
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue;
      const rawSource = typeof item.text === 'string'
        ? item.text
        : (typeof item.source === 'string' ? item.source : '');
      const source = rawSource.trim().slice(0, 400);
      if (!source) continue;
      const entry = { source };
      const rawTranslation = typeof item.translated === 'string'
        ? item.translated
        : (typeof item.translation === 'string' ? item.translation : '');
      const translation = rawTranslation.trim().slice(0, 400);
      if (translation) entry.translation = translation;
      list.push(entry);
      if (list.length >= 4) break;
    }
    if (list.length > 0) out.context = list;
  }
  return out;
}

function tryParseJsonText(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return undefined;
  }
}

function parseBatchTranslations(rawContent, expectedItems) {
  const map = new Map();
  if (!Array.isArray(expectedItems) || expectedItems.length === 0) return map;
  const expectedIds = new Set(expectedItems.map((item) => String(item.id)));
  let cleaned = String(rawContent || '').trim();
  const fenceMatch = cleaned.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenceMatch) {
    cleaned = fenceMatch[1].trim();
  }

  let parsed = tryParseJsonText(cleaned);
  if (parsed === undefined) {
    const candidates = [];
    const firstObj = cleaned.indexOf('{');
    const lastObj = cleaned.lastIndexOf('}');
    if (firstObj !== -1 && lastObj > firstObj) {
      candidates.push({ start: firstObj, end: lastObj + 1 });
    }
    const firstArr = cleaned.indexOf('[');
    const lastArr = cleaned.lastIndexOf(']');
    if (firstArr !== -1 && lastArr > firstArr) {
      candidates.push({ start: firstArr, end: lastArr + 1 });
    }
    candidates.sort((a, b) => a.start - b.start);
    for (const candidate of candidates) {
      const attempt = tryParseJsonText(cleaned.slice(candidate.start, candidate.end));
      if (attempt !== undefined) {
        parsed = attempt;
        break;
      }
    }
  }

  const entries = Array.isArray(parsed)
    ? parsed
    : (parsed && typeof parsed === 'object' && Array.isArray(parsed.translations)
        ? parsed.translations
        : null);
  if (!entries) return map;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.id === null || entry.id === undefined) continue;
    const key = String(entry.id);
    if (!expectedIds.has(key) || map.has(key)) continue;
    if (typeof entry.text !== 'string') continue;
    const text = entry.text.trim();
    if (!text || text.length > MAX_RESPONSE_TEXT_LENGTH) continue;
    map.set(key, text);
  }
  return map;
}

async function translateBatchViaOpenAICompatible(items, context, settings) {
  const system = buildEffectiveSystemPrompt(settings, { mode: 'batch' });
  const normContext = normalizeBatchContext(context);
  const payload = {};
  if (normContext.title) payload.title = normContext.title;
  if (normContext.context) payload.context = normContext.context;
  payload.items = items.map((item) => ({ id: item.id, text: item.text }));
  const rawContent = await callOpenAICompatibleChat([
    { role: 'system', content: system },
    { role: 'user', content: JSON.stringify(payload) }
  ], settings);
  return parseBatchTranslations(rawContent, items);
}

// 翻译一个文本片段。绝不擅自修改持久化的首选引擎。
async function translateOne(text, settings) {
  const requestedProvider = settings.provider || 'google';
  if (requestedProvider === 'google') {
    const translated = await executeWithRetry(() => translateViaGoogle(text, settings.targetLang, settings.keepTerms));
    return {
      translated,
      provider: {
        requestedProviderId: 'google',
        effectiveProviderId: 'google',
        fellBack: false,
        fallbackReason: null
      }
    };
  }

  try {
    const translated = await executeWithRetry(() => translateViaOpenAICompatible(text, settings));
    return {
      translated,
      provider: {
        requestedProviderId: requestedProvider,
        effectiveProviderId: requestedProvider,
        fellBack: false,
        fallbackReason: null
      }
    };
  } catch (err) {
    const te = err instanceof TranslationError
      ? err
      : new TranslationError(String(err && err.message || err), 'non-retryable');
    const canFallback =
      settings.autoFallbackToGoogle === true &&
      (te.category === 'rate-limited' || te.category === 'retryable');
    if (!canFallback) throw te;

    try {
      const translated = await executeWithRetry(() => translateViaGoogle(text, settings.targetLang, settings.keepTerms));
      return {
        translated,
        provider: {
          requestedProviderId: requestedProvider,
          effectiveProviderId: 'google',
          fellBack: true,
          fallbackReason: te.category
        }
      };
    } catch (gErr) {
      throw new TranslationError(
        `${te.message}（已按用户策略回退 Google 仍失败: ${gErr && gErr.message || gErr}）`,
        te.category,
        te.httpStatus,
        te.retryAfterMs
      );
    }
  }
}

async function translateBatch(items, context, settings) {
  const requestedProvider = settings.provider || 'google';
  if (requestedProvider === 'google') {
    const results = [];
    for (const item of items) {
      try {
        const single = await translateOne(item.text, settings);
        results.push({
          id: item.id,
          ok: true,
          translated: single.translated,
          provider: single.provider
        });
      } catch (err) {
        const te = err instanceof TranslationError ? err : null;
        results.push({
          id: item.id,
          ok: false,
          error: String(err && err.message || err),
          category: te ? te.category : 'non-retryable',
          httpStatus: te ? te.httpStatus : null
        });
      }
    }
    return {
      ok: true,
      results,
      provider: {
        requestedProviderId: 'google',
        effectiveProviderId: 'google',
        fellBack: false,
        fallbackReason: null
      },
      mode: 'google-single'
    };
  }

  const batchProvider = {
    requestedProviderId: requestedProvider,
    effectiveProviderId: requestedProvider,
    fellBack: false,
    fallbackReason: null
  };
  let parsedMap;
  try {
    parsedMap = await executeWithRetry(() => translateBatchViaOpenAICompatible(items, context, settings));
  } catch (err) {
    const te = err instanceof TranslationError
      ? err
      : new TranslationError(String(err && err.message || err), 'non-retryable');
    if (te.category === 'invalid-response') {
      parsedMap = new Map();
    } else if (
      settings.autoFallbackToGoogle === true &&
      (te.category === 'rate-limited' || te.category === 'retryable')
    ) {
      const fallbackProvider = {
        requestedProviderId: requestedProvider,
        effectiveProviderId: 'google',
        fellBack: true,
        fallbackReason: te.category
      };
      const results = [];
      for (const item of items) {
        try {
          const translated = await executeWithRetry(() =>
            translateViaGoogle(item.text, settings.targetLang, settings.keepTerms)
          );
          results.push({
            id: item.id,
            ok: true,
            translated,
            provider: fallbackProvider
          });
        } catch (gErr) {
          const gTe = gErr instanceof TranslationError ? gErr : null;
          results.push({
            id: item.id,
            ok: false,
            error: `${te.message}（已按用户策略回退 Google 仍失败: ${gErr && gErr.message || gErr}）`,
            category: gTe ? gTe.category : te.category,
            httpStatus: gTe ? gTe.httpStatus : te.httpStatus
          });
        }
      }
      return {
        ok: true,
        results,
        provider: fallbackProvider,
        mode: 'google-fallback'
      };
    } else {
      throw te;
    }
  }

  const results = [];
  let missingCount = 0;
  for (const item of items) {
    const key = String(item.id);
    if (parsedMap.has(key)) {
      results.push({
        id: item.id,
        ok: true,
        translated: parsedMap.get(key),
        provider: batchProvider
      });
    } else {
      missingCount += 1;
      try {
        const single = await translateOne(item.text, settings);
        results.push({
          id: item.id,
          ok: true,
          translated: single.translated,
          provider: single.provider
        });
      } catch (err) {
        const te = err instanceof TranslationError ? err : null;
        results.push({
          id: item.id,
          ok: false,
          error: String(err && err.message || err),
          category: te ? te.category : 'non-retryable',
          httpStatus: te ? te.httpStatus : null
        });
      }
    }
  }

  const mode = missingCount === 0
    ? 'batch'
    : (missingCount < items.length ? 'batch-partial' : 'single-fallback');
  const succeeded = results.filter((entry) => entry.ok);
  const allSucceededFellBack =
    succeeded.length > 0 && succeeded.every((entry) => entry.provider && entry.provider.fellBack);
  return {
    ok: true,
    results,
    provider: allSucceededFellBack ? succeeded[0].provider : batchProvider,
    mode
  };
}

const TRUSTED_EXTENSION_PAGES = new Set(['options.html', 'popup.html']);

function isTrustedExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.frameId !== undefined && sender.frameId !== 0) return false;
  let parsed;
  try {
    parsed = new URL(sender.url || '');
  } catch (e) {
    return false;
  }
  const expectedOrigin = `chrome-extension://${chrome.runtime.id}`;
  if (parsed.protocol !== 'chrome-extension:' || parsed.host !== chrome.runtime.id) return false;
  if (sender.origin !== undefined && sender.origin !== expectedOrigin) return false;
  if (parsed.username || parsed.password) return false;
  const page = parsed.pathname.replace(/^\/+/, '');
  return TRUSTED_EXTENSION_PAGES.has(page);
}

// 处理来自 content script / popup / options 的消息。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!sender || sender.id !== chrome.runtime.id || !msg || typeof msg !== 'object') {
    return false;
  }

  if (msg.type === 'TRANSLATE') {
    const text = typeof msg.text === 'string' ? msg.text.trim() : '';
    if (!text || text.length > MAX_TEXT_LENGTH) {
      sendResponse({ ok: false, error: '待翻译文本无效或超出长度限制', category: 'non-retryable' });
      return false;
    }
    (async () => {
      try {
        const settings = await getSettings();
        const result = await runWithConcurrency(() => translateOne(text, settings));
        sendResponse({ ok: true, translated: result.translated, provider: result.provider });
      } catch (e) {
        const te = e instanceof TranslationError ? e : null;
        sendResponse({
          ok: false,
          error: String(e && e.message || e),
          category: te ? te.category : 'non-retryable',
          httpStatus: te ? te.httpStatus : null
        });
      }
    })();
    return true;
  }

  if (msg.type === 'TRANSLATE_BATCH') {
    if (!Array.isArray(msg.items) || msg.items.length < 1 || msg.items.length > 25) {
      sendResponse({ ok: false, error: '批量翻译条目无效或数量超出限制', category: 'non-retryable' });
      return false;
    }
    const items = [];
    const seenIds = new Set();
    let totalChars = 0;
    for (const rawItem of msg.items) {
      if (!rawItem || typeof rawItem !== 'object') {
        sendResponse({ ok: false, error: '批量翻译条目格式无效', category: 'non-retryable' });
        return false;
      }
      const id = rawItem.id;
      const validId =
        (typeof id === 'number' && Number.isFinite(id)) ||
        (typeof id === 'string' && id.trim().length > 0 && id.length <= 64);
      if (!validId) {
        sendResponse({ ok: false, error: '批量翻译条目 id 无效', category: 'non-retryable' });
        return false;
      }
      const idKey = String(id);
      if (seenIds.has(idKey)) {
        sendResponse({ ok: false, error: '批量翻译条目 id 重复', category: 'non-retryable' });
        return false;
      }
      const text = typeof rawItem.text === 'string' ? rawItem.text.trim() : '';
      if (!text || text.length > 4000) {
        sendResponse({ ok: false, error: '批量翻译文本无效或单条超出长度限制', category: 'non-retryable' });
        return false;
      }
      totalChars += text.length;
      if (totalChars > MAX_TEXT_LENGTH) {
        sendResponse({ ok: false, error: '批量翻译总字符数超出长度限制', category: 'non-retryable' });
        return false;
      }
      seenIds.add(idKey);
      items.push({ id, text });
    }
    const context = normalizeBatchContext(msg.context);
    (async () => {
      try {
        const settings = await getSettings();
        const result = await runWithConcurrency(() => translateBatch(items, context, settings));
        sendResponse(result);
      } catch (e) {
        const te = e instanceof TranslationError ? e : null;
        sendResponse({
          ok: false,
          error: String(e && e.message || e),
          category: te ? te.category : 'non-retryable',
          httpStatus: te ? te.httpStatus : null
        });
      }
    })();
    return true;
  }

  if (msg.type === 'TEST_TRANSLATE') {
    if (!isTrustedExtensionPage(sender)) {
      sendResponse({ ok: false, error: '仅允许设置页或弹窗执行连接测试', category: 'configuration' });
      return false;
    }
    const text = typeof msg.text === 'string' && msg.text.trim()
      ? msg.text.trim().slice(0, 500)
      : 'Hello, world!';
    (async () => {
      try {
        const current = await getSettings();
        const draft = resolveDraftSettings(current, msg.draft);
        const result = await runWithConcurrency(() => translateOne(text, draft));
        sendResponse({ ok: true, translated: result.translated, provider: result.provider });
      } catch (e) {
        const te = e instanceof TranslationError ? e : null;
        sendResponse({
          ok: false,
          error: String(e && e.message || e),
          category: te ? te.category : 'non-retryable',
          httpStatus: te ? te.httpStatus : null
        });
      }
    })();
    return true;
  }

  if (msg.type === 'LIST_MODELS') {
    if (!isTrustedExtensionPage(sender)) {
      sendResponse({ ok: false, error: '仅允许设置页或弹窗获取模型列表', category: 'configuration' });
      return false;
    }
    (async () => {
      try {
        const current = await getSettings();
        const draft = resolveDraftSettings(current, msg.draft);
        const result = await runWithConcurrency(() => listModelsViaOpenAICompatible(draft));
        sendResponse({ ok: true, provider: result.provider, models: result.models });
      } catch (e) {
        const te = e instanceof TranslationError ? e : null;
        sendResponse({
          ok: false,
          error: String(e && e.message || e),
          category: te ? te.category : 'non-retryable',
          httpStatus: te ? te.httpStatus : null
        });
      }
    })();
    return true;
  }

  if (msg.type === 'GET_PUBLIC_SETTINGS') {
    (async () => {
      try {
        sendResponse({ ok: true, settings: await getPublicSettings() });
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'OPEN_KEY_SETUP') {
    const rawProvider = typeof msg.provider === 'string' ? msg.provider.trim() : '';
    const targetProvider = isPaidProvider(rawProvider) ? rawProvider : '';
    const optionsUrl = chrome.runtime.getURL(
      targetProvider ? `options.html?setupProvider=${encodeURIComponent(targetProvider)}` : 'options.html'
    );
    (async () => {
      try {
        await chrome.tabs.create({ url: optionsUrl, active: true });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  return false;
});

// 快捷键 Alt+Shift+T：切换当前标签页的双语字幕开关（无需 tabs 权限）。
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-translation') return;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs[0];
    if (!tab || tab.id == null) return;
    try {
      await chrome.tabs.sendMessage(tab.id, { type: 'TOGGLE_REQUEST' });
    } catch (e) { /* 非 YouTube 标签页或尚未注入时忽略 */ }
  } catch (e) { /* ignore */ }
});
