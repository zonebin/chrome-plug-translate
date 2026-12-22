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

// Google 翻译（免费，无需 Key）。返回翻译文本。
async function translateViaGoogle(text, targetLang) {
  const tl = langToCode(targetLang);
  const url = 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=' +
    encodeURIComponent(tl) + '&dt=t&q=' + encodeURIComponent(text);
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
  const trimmed = out.trim();
  if (!trimmed) throw new TranslationError('Google 翻译返回为空', 'invalid-response');
  if (trimmed.length > MAX_RESPONSE_TEXT_LENGTH) {
    throw new TranslationError('Google 翻译返回文本超出长度限制', 'invalid-response');
  }
  return trimmed;
}

async function translateViaOpenAICompatible(text, settings) {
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

  const system =
    `You are a professional subtitle translator. Translate the user's subtitle text into ` +
    `${settings.targetLang}. Preserve meaning, tone and emphasis. ` +
    `Return ONLY the translated text with no quotes, no explanations, no notes. ` +
    `Keep line breaks and punctuation natural.`;

  const body = {
    model,
    temperature: 0.2,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: text }
    ]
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
      `翻译接口错误 ${resp.status}${errText ? ': ' + errText : ''}`,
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

// 翻译一个文本片段。绝不擅自修改持久化的首选引擎。
async function translateOne(text, settings) {
  const requestedProvider = settings.provider || 'google';
  if (requestedProvider === 'google') {
    const translated = await executeWithRetry(() => translateViaGoogle(text, settings.targetLang));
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
      const translated = await executeWithRetry(() => translateViaGoogle(text, settings.targetLang));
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

function isTrustedExtensionPage(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  if (sender.tab) return false;
  const url = sender.url || '';
  return url.startsWith(chrome.runtime.getURL(''));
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
        // 使用草稿进行测试，不覆盖已保存的首选设置
        const draftInput = msg.draft && typeof msg.draft === 'object' ? msg.draft : {};
        const draft = sanitizeSettings(Object.assign({}, current, draftInput, {
          apiKey: typeof draftInput.apiKey === 'string' && draftInput.apiKey.trim()
            ? draftInput.apiKey.trim()
            : current.apiKey
        }));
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
