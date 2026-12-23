// x-article-translate.js — X 长文逐段翻译（带会话取消、版本校验、有界缓存与可重试错误状态）。

(function () {
  'use strict';

  const ARTICLE_CONTAINER_SELECTOR = '[data-testid="twitterArticleRichTextView"]';
  const BLOCK_SELECTOR = [
    '[data-testid="twitterArticleRichTextView"] .longform-unstyled',
    '[data-testid="twitterArticleRichTextView"] .longform-header',
    '[data-testid="twitterArticleRichTextView"] .longform-blockquote'
  ].join(', ');

  const FLAG_ATTR = 'data-x-translate-text';
  const NODE_ATTR = 'data-x-translate-node';
  const NODE_CLASS = 'x-translate-node';
  const STATUS_ATTR = 'data-x-translate-status';
  const QUEUE_INTERVAL_MS = 220;
  const NODE_CHECK_INTERVAL_MS = 4000;
  const MAX_TEXT_LENGTH = 12000;
  const REQUEST_CHUNK_LENGTH = 1800;
  const MAX_CACHE_ENTRIES = 200;
  const DEFAULT_KEEP_TERMS = 'LLM, RAG, API, GPU, SDK, Transformer, token, prompt';

  let settings = null;
  let watching = false;
  let nodeCheckTimer = null;
  let queueTimer = null;
  let inFlight = false;
  let sessionGen = 0;
  let blockIdCounter = 0;
  const pendingQueue = new Map();
  const translationCache = new Map(); // cacheKey -> translated (LRU via Map insertion order)

  const observer = new MutationObserver(() => {
    if (!settings || !settings.xArticleAutoTranslate) return;
    scanArticle();
  });

  function normalizeKeepTermsText(raw) {
    if (typeof raw !== 'string') return '';
    return raw
      .split(/[,，;\n；]+/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 60)
      .join(', ');
  }

  function shortStableHash(text) {
    const str = String(text || '');
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function sanitizePublicSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const systemPrompt = typeof src.systemPrompt === 'string' ? src.systemPrompt.trim() : '';
    const keepTerms = src.keepTerms === undefined
      ? DEFAULT_KEEP_TERMS
      : normalizeKeepTermsText(src.keepTerms);
    const defaultKeepNorm = normalizeKeepTermsText(DEFAULT_KEEP_TERMS);
    const promptHash = (systemPrompt || keepTerms !== defaultKeepNorm)
      ? 'p' + shortStableHash(`${systemPrompt}\n${keepTerms}`)
      : '';
    return {
      xArticleAutoTranslate: Boolean(src.xArticleAutoTranslate),
      targetLang: typeof src.targetLang === 'string' && src.targetLang ? src.targetLang : '简体中文',
      provider: typeof src.provider === 'string' && src.provider ? src.provider : 'google',
      model: typeof src.model === 'string' ? src.model : '',
      promptHash
    };
  }

  function settingsSignature(s) {
    if (!s) return '';
    return `${s.targetLang}|${s.provider}|${s.model}|${s.promptHash || ''}`;
  }

  function makeCacheKey(text, s) {
    return `${settingsSignature(s)}\n${text}`;
  }

  function cacheGet(key) {
    if (!translationCache.has(key)) return null;
    const val = translationCache.get(key);
    translationCache.delete(key);
    translationCache.set(key, val);
    return val;
  }

  function cacheSet(key, val) {
    if (translationCache.has(key)) translationCache.delete(key);
    translationCache.set(key, val);
    while (translationCache.size > MAX_CACHE_ENTRIES) {
      const oldest = translationCache.keys().next().value;
      translationCache.delete(oldest);
    }
  }

  readSettings();

  function readSettings() {
    chrome.storage.local.get('settings').then((data) => {
      applySettings(data && data.settings);
    }).catch(() => {});
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    applySettings(changes.settings.newValue);
  });

  function applySettings(raw) {
    const prevSig = settingsSignature(settings);
    const next = sanitizePublicSettings(raw);
    const nextSig = settingsSignature(next);
    settings = next;

    if (prevSig && prevSig !== nextSig) {
      teardown();
      translationCache.clear();
    }

    if (settings.xArticleAutoTranslate) {
      watchArticle();
    } else {
      teardown();
    }
  }

  function watchArticle() {
    if (!watching) {
      observer.observe(document.documentElement, {
        subtree: true,
        childList: true,
        characterData: true
      });
      watching = true;
    }
    if (!nodeCheckTimer) {
      nodeCheckTimer = setInterval(scanArticle, NODE_CHECK_INTERVAL_MS);
    }
    scanArticle();
  }

  function teardown() {
    sessionGen += 1;
    if (watching) {
      observer.disconnect();
      watching = false;
    }
    if (nodeCheckTimer) {
      clearInterval(nodeCheckTimer);
      nodeCheckTimer = null;
    }
    if (queueTimer) {
      clearInterval(queueTimer);
      queueTimer = null;
    }
    pendingQueue.clear();
    inFlight = false;
    translationCache.clear();
    document.querySelectorAll('[' + NODE_ATTR + '="true"]').forEach((node) => node.remove());
    document.querySelectorAll('[' + FLAG_ATTR + ']').forEach((node) => node.removeAttribute(FLAG_ATTR));
  }

  function normalizeText(block) {
    return (block.textContent || '').replace(/\s+/g, ' ').trim();
  }

  function scanArticle() {
    if (!settings || !settings.xArticleAutoTranslate) return;
    const container = document.querySelector(ARTICLE_CONTAINER_SELECTOR);
    if (!container) return;

    const blocks = container.querySelectorAll(BLOCK_SELECTOR);
    for (const block of blocks) {
      if (!shouldTranslate(block)) continue;
      const text = normalizeText(block);
      if (!text || text.length > MAX_TEXT_LENGTH) continue;
      const prevFlag = block.getAttribute(FLAG_ATTR);
      const changed = prevFlag !== null && prevFlag !== text;
      if (prevFlag !== null && !changed) {
        repairMarkerPosition(block);
        continue;
      }

      block.setAttribute(FLAG_ATTR, text);
      if (!block.dataset.xTranslateId) {
        blockIdCounter += 1;
        block.dataset.xTranslateId = 'xat-' + blockIdCounter;
      }
      pendingQueue.set(block.dataset.xTranslateId, { block, text });
    }
    scheduleFlush();
  }

  function repairMarkerPosition(block) {
    const id = block.dataset.xTranslateId;
    if (!id) return;
    const marker = document.querySelector('[' + NODE_ATTR + '="true"][data-x-owner="' + id + '"]');
    if (!marker) return;
    if (block.nextElementSibling !== marker) {
      block.after(marker);
    }
  }

  function shouldTranslate(block) {
    if (block.getAttribute('aria-hidden') === 'true') return false;
    if (block.closest('[aria-hidden="true"]')) return false;
    if (block.closest('[contenteditable="true"]')) return false;
    if (block.querySelector('[' + NODE_ATTR + '="true"]')) return false;
    return isEnglishText(block.textContent);
  }

  function isEnglishText(text) {
    const value = (text || '').replace(/\s+/g, ' ').trim();
    if (value.length < 8) return false;

    const latinChars = (value.match(/[A-Za-z]/g) || []).length;
    if (latinChars / value.length < 0.7) return false;
    if (value.split(/\s+/).filter(Boolean).length < 5) return false;
    if (/[\u3400-\u4DBF\u4E00-\u9FFF\u3000-\u303F\uFF00-\uFFEF]/.test(value)) return false;
    return true;
  }

  function scheduleFlush() {
    if (queueTimer || !pendingQueue.size) return;
    queueTimer = setInterval(flushQueue, QUEUE_INTERVAL_MS);
  }

  function flushQueue() {
    if (inFlight) return;
    if (!settings || !settings.xArticleAutoTranslate) {
      teardown();
      return;
    }
    const next = pendingQueue.entries().next();
    if (next.done) {
      clearInterval(queueTimer);
      queueTimer = null;
      return;
    }

    const [blockId, item] = next.value;
    const container = document.querySelector(ARTICLE_CONTAINER_SELECTOR);
    if (!item.block.isConnected || !container || !container.contains(item.block)) {
      pendingQueue.delete(blockId);
      removeOwnerMarker(blockId);
      return;
    }

    const gen = sessionGen;
    const activeSettings = Object.assign({}, settings);
    inFlight = true;

    translateArticleText(item.text, activeSettings, gen).then((translated) => {
      if (gen !== sessionGen) return;
      pendingQueue.delete(blockId);
      inFlight = false;

      const curContainer = document.querySelector(ARTICLE_CONTAINER_SELECTOR);
      if (!item.block.isConnected || !curContainer || !curContainer.contains(item.block)) {
        removeOwnerMarker(blockId);
        return;
      }
      if (normalizeText(item.block) !== item.text) {
        item.block.removeAttribute(FLAG_ATTR);
        return;
      }

      cacheSet(makeCacheKey(item.text, activeSettings), translated);
      insertMarker(item.block, blockId, translated, 'ok');
    }).catch((error) => {
      if (gen !== sessionGen) return;
      pendingQueue.delete(blockId);
      inFlight = false;
      console.warn('[X 文章翻译]', error);

      // 失败后不留下永久“已处理”标记，显示可点击重试的状态节点
      item.block.removeAttribute(FLAG_ATTR);
      const errMsg = (error && error.message) ? String(error.message).slice(0, 80) : '翻译失败';
      insertMarker(item.block, blockId, '翻译失败（点击重试）：' + errMsg, 'error', () => {
        if (!settings || !settings.xArticleAutoTranslate) return;
        const text = normalizeText(item.block);
        if (!text) return;
        item.block.setAttribute(FLAG_ATTR, text);
        pendingQueue.set(blockId, { block: item.block, text });
        scheduleFlush();
      });
    }).finally(() => {
      if (gen === sessionGen && !pendingQueue.size && queueTimer) {
        clearInterval(queueTimer);
        queueTimer = null;
      }
    });
  }

  async function translateArticleText(text, activeSettings, gen) {
    const cacheKey = makeCacheKey(text, activeSettings);
    const cached = cacheGet(cacheKey);
    if (cached !== null) return cached;

    if (text.length <= REQUEST_CHUNK_LENGTH) {
      return sendTranslateRequest(text);
    }

    const chunks = splitTranslationText(text, REQUEST_CHUNK_LENGTH);
    const translatedChunks = [];
    for (const chunk of chunks) {
      if (gen !== sessionGen) throw new Error('已取消');
      translatedChunks.push(await sendTranslateRequest(chunk));
    }
    return translatedChunks.join(' ');
  }

  function sendTranslateRequest(text) {
    return chrome.runtime.sendMessage({ type: 'TRANSLATE', text }).then((response) => {
      if (response && response.ok) return response.translated;
      throw new Error((response && response.error) || '翻译失败');
    });
  }

  function splitTranslationText(text, maxLength) {
    const chunks = [];
    let remaining = text;
    while (remaining.length > maxLength) {
      let cut = -1;
      for (let i = maxLength; i >= Math.floor(maxLength * 0.55); i--) {
        if (/[.!?。！？]\s/.test(remaining.slice(i - 1, i + 1))) {
          cut = i;
          break;
        }
      }
      if (cut < 0) cut = remaining.lastIndexOf(' ', maxLength);
      if (cut < Math.floor(maxLength * 0.4)) cut = maxLength;

      chunks.push(remaining.slice(0, cut).trim());
      remaining = remaining.slice(cut).trim();
    }
    if (remaining) chunks.push(remaining);
    return chunks.filter(Boolean);
  }

  function removeOwnerMarker(blockId) {
    document.querySelectorAll('[' + NODE_ATTR + '="true"][data-x-owner="' + blockId + '"]')
      .forEach((node) => node.remove());
  }

  function insertMarker(block, blockId, text, status, onRetry) {
    if (!block.isConnected) return;

    let node = document.querySelector('[' + NODE_ATTR + '="true"][data-x-owner="' + blockId + '"]');
    if (!node) {
      node = document.createElement('p');
      node.setAttribute(NODE_ATTR, 'true');
      node.setAttribute('data-x-owner', blockId);
      node.className = NODE_CLASS;
      block.after(node);
    } else if (block.nextElementSibling !== node) {
      block.after(node);
    }

    node.setAttribute(STATUS_ATTR, status);
    node.textContent = text;
    node.onclick = null;
    node.removeAttribute('role');
    node.removeAttribute('tabindex');
    node.style.cursor = '';

    if (status === 'error' && typeof onRetry === 'function') {
      node.setAttribute('role', 'button');
      node.setAttribute('tabindex', '0');
      node.style.cursor = 'pointer';
      node.onclick = onRetry;
      node.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onRetry();
        }
      };
    } else {
      node.onkeydown = null;
    }
  }
})();
