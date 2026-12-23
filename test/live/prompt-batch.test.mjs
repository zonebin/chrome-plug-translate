import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const commonSrc = fs.readFileSync(path.join(root, 'common.js'), 'utf8');
const backgroundSrc = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
const xArticleSrc = fs.readFileSync(path.join(root, 'x-article-translate.js'), 'utf8');

function loadCommon(initialSettings = {}) {
  let stored = { settings: structuredClone(initialSettings) };
  const chrome = {
    storage: {
      local: {
        async get(key) {
          return { [key]: stored[key] ? structuredClone(stored[key]) : undefined };
        },
        async set(obj) {
          stored = Object.assign({}, stored, structuredClone(obj));
        }
      }
    }
  };
  const ctx = vm.createContext({ chrome, URL, console, Promise, Math, RegExp, Set, Map, Array, Object, Number, String, JSON });
  vm.runInContext(commonSrc, ctx, { filename: 'common.js' });
  return ctx;
}

function loadBackground({ initialSettings = {}, fetchImpl }) {
  const listeners = [];
  let stored = { settings: structuredClone(initialSettings) };
  const chrome = {
    runtime: {
      id: 'ext-test-id',
      getURL: (p) => `chrome-extension://ext-test-id/${p || ''}`,
      onMessage: { addListener: (fn) => listeners.push(fn) }
    },
    commands: { onCommand: { addListener: () => {} } },
    permissions: { contains: async () => true },
    tabs: { query: async () => [], sendMessage: async () => {}, create: async () => {} },
    storage: {
      local: {
        async get(key) {
          return { [key]: stored[key] ? structuredClone(stored[key]) : undefined };
        },
        async set(obj) {
          stored = Object.assign({}, stored, structuredClone(obj));
        }
      }
    }
  };
  const ctx = vm.createContext({
    chrome,
    URL,
    console,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    fetch: fetchImpl,
    importScripts: () => vm.runInContext(commonSrc, ctx, { filename: 'common.js' })
  });
  vm.runInContext(backgroundSrc, ctx, { filename: 'background.js' });

  function sendMessage(msg, sender = { id: 'ext-test-id', url: 'https://www.youtube.com/watch?v=1', tab: { id: 1 } }) {
    return new Promise((resolve) => {
      let handled = false;
      for (const fn of listeners) {
        const ret = fn(msg, sender, (resp) => {
          handled = true;
          resolve(resp);
        });
        if (ret === true) {
          handled = true;
          break;
        }
      }
      if (!handled) resolve(undefined);
    });
  }

  return { ctx, sendMessage };
}

function extractSlice(src, startMarker, endMarker) {
  const start = src.indexOf(startMarker);
  const end = src.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not locate slice: ${startMarker} .. ${endMarker}`);
  return src.slice(start, end);
}

test('common.js builds effective prompts, hashes cache tags safely, and protects keep-terms', () => {
  const ctx = loadCommon();

  assert.deepEqual(
    Array.from(ctx.parseKeepTerms('LLM, rag，API; token\nRAG\n  GPU  ')),
    ['LLM', 'rag', 'API', 'token', 'GPU']
  );

  // Default prompt + default keep-terms MUST keep empty cache tag for regression compatibility.
  assert.equal(ctx.getPromptCacheTag({ systemPrompt: '', keepTerms: ctx.DEFAULT_KEEP_TERMS }), '');
  assert.equal(ctx.getPromptCacheTag({ systemPrompt: '   ', keepTerms: 'llm, rag, api, gpu, sdk, transformer, token, prompt' }), '');

  const customTag = ctx.getPromptCacheTag({ systemPrompt: 'Be concise. {{targetLang}}', keepTerms: ctx.DEFAULT_KEEP_TERMS });
  const clearedTermsTag = ctx.getPromptCacheTag({ systemPrompt: '', keepTerms: '' });
  assert.match(customTag, /^p[a-z0-9]+$/);
  assert.match(clearedTermsTag, /^p[a-z0-9]+$/);
  assert.notEqual(customTag, clearedTermsTag);

  const singlePrompt = ctx.buildEffectiveSystemPrompt(
    { systemPrompt: 'Translate into {{targetLang}} and keep tone.', keepTerms: 'LLM, RAG', targetLang: '简体中文' },
    { mode: 'single' }
  );
  assert.ok(singlePrompt.includes('Translate into 简体中文'));
  assert.ok(singlePrompt.includes('LLM, RAG'));
  assert.ok(singlePrompt.includes('Return ONLY the translated text'));

  const batchNoPlaceholder = ctx.buildEffectiveSystemPrompt(
    { systemPrompt: 'Keep technical terms.', keepTerms: 'MCP', targetLang: '日本語' },
    { mode: 'batch' }
  );
  assert.ok(batchNoPlaceholder.includes('Target language: 日本語.'));
  assert.ok(batchNoPlaceholder.includes('MCP'));
  assert.ok(batchNoPlaceholder.includes('{"translations":'));

  // ASCII word boundaries: CAPITAL must not be modified by API; original casing preserved.
  const masked = ctx.protectKeepTerms('We call an api for LLM CAPITAL rag.', 'API, LLM, RAG');
  assert.equal(masked.text.includes('CAPITAL'), true);
  assert.equal(masked.text.includes('LLM'), false);
  assert.equal(ctx.restoreKeepTerms(masked.text.toLowerCase().replace(/zztk(\d+)zz/g, 'ZZ TK $1 ZZ'), masked.tokens), 'we call an api for LLM capital rag.');

  // Input already containing placeholder pattern is safely skipped.
  const preMasked = ctx.protectKeepTerms('Example ZZTK0ZZ and LLM', 'LLM');
  assert.equal(preMasked.text, 'Example ZZTK0ZZ and LLM');
  assert.equal(preMasked.tokens.length, 0);

  // toPublicSettings strips raw systemPrompt/keepTerms and exposes promptCacheTag + batch settings.
  const safe = ctx.sanitizeSettings({ systemPrompt: 'Custom', keepTerms: '', batchTranslateEnabled: false, batchSize: 99 });
  assert.equal(safe.keepTerms, '');
  assert.equal(safe.batchTranslateEnabled, false);
  assert.equal(safe.batchSize, 20);

  const pub = ctx.toPublicSettings(safe);
  assert.equal('systemPrompt' in pub, false);
  assert.equal('keepTerms' in pub, false);
  assert.match(pub.promptCacheTag, /^p[a-z0-9]+$/);
  assert.equal(pub.batchTranslateEnabled, false);
  assert.equal(pub.batchSize, 20);
});

test('background.js translateBatch maps preceding context, handles partial fallback, and protects Google terms', async () => {
  const sentBodies = [];
  const { ctx, sendMessage } = loadBackground({
    initialSettings: {
      styleRev: 3,
      provider: 'deepseek',
      apiKey: 'sk-test-batch',
      baseUrl: 'https://api.deepseek.com/v1',
      model: 'deepseek-chat',
      targetLang: '简体中文',
      systemPrompt: 'Translate naturally into {{targetLang}}.',
      keepTerms: 'LLM, RAG'
    },
    fetchImpl: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      sentBodies.push(body);
      const userMsg = body.messages[1].content;
      // Batch request
      if (sentBodies.length === 1) {
        const parsed = JSON.parse(userMsg);
        assert.equal(parsed.title, 'Building RAG Systems');
        assert.equal(Array.isArray(parsed.context), true);
        assert.equal(parsed.context[0].source, 'Prev line');
        assert.equal(parsed.context[0].translation, '上一句');
        assert.equal(parsed.items.length, 2);
        // Return fenced JSON with only id 10 (id 11 intentionally omitted to trigger partial single fallback).
        return {
          ok: true,
          text: async () => JSON.stringify({
            choices: [{
              message: {
                content: '```json\n{"translations":[{"id":10,"text":"使用 LLM 检索"},{"id":999,"text":"ignored"}]}\n```'
              }
            }]
          })
        };
      }
      // Single fallback request for missing item 11
      return {
        ok: true,
        text: async () => JSON.stringify({
          choices: [{ message: { content: '单句补齐：' + userMsg } }]
        })
      };
    }
  });

  const resp = await sendMessage({
    type: 'TRANSLATE_BATCH',
    items: [
      { id: 10, text: 'Retrieve with LLM' },
      { id: 11, text: 'Then answer with RAG' }
    ],
    context: {
      title: 'Building RAG Systems',
      preceding: [{ text: 'Prev line', translated: '上一句' }]
    }
  });

  assert.equal(resp.ok, true);
  assert.equal(resp.results.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(resp.results[0])), {
    id: 10,
    ok: true,
    translated: '使用 LLM 检索',
    provider: {
      requestedProviderId: 'deepseek',
      effectiveProviderId: 'deepseek',
      fellBack: false,
      fallbackReason: null
    }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(resp.results[1])), {
    id: 11,
    ok: true,
    translated: '单句补齐：Then answer with RAG',
    provider: {
      requestedProviderId: 'deepseek',
      effectiveProviderId: 'deepseek',
      fellBack: false,
      fallbackReason: null
    }
  });
  assert.equal(sentBodies.length, 2);
  assert.ok(sentBodies[0].messages[0].content.includes('Translate naturally into 简体中文.'));
  assert.ok(sentBodies[0].messages[0].content.includes('LLM, RAG'));

  // parseBatchTranslations handles bare array and drops duplicate/invalid IDs.
  const parsedMap = ctx.parseBatchTranslations(
    '[{"id":1,"text":"A"},{"id":1,"text":"DUP"},{"id":2,"text":"   "},{"id":3,"text":"C"}]',
    [{ id: 1, text: 'x' }, { id: 2, text: 'y' }, { id: 3, text: 'z' }]
  );
  assert.equal(parsedMap.get('1'), 'A');
  assert.equal(parsedMap.has('2'), false);
  assert.equal(parsedMap.get('3'), 'C');

  // Validation rejects empty and duplicate-id batches.
  const badEmpty = await sendMessage({ type: 'TRANSLATE_BATCH', items: [] });
  assert.equal(badEmpty.ok, false);
  const badDup = await sendMessage({
    type: 'TRANSLATE_BATCH',
    items: [{ id: 1, text: 'a' }, { id: 1, text: 'b' }]
  });
  assert.equal(badDup.ok, false);
});

test('background.js does not single-fallback storm on 401 and protects keep-terms for Google', async () => {
  let calls = 0;
  const authBg = loadBackground({
    initialSettings: { styleRev: 3, provider: 'openai', apiKey: 'sk-bad', targetLang: '简体中文' },
    fetchImpl: async () => {
      calls += 1;
      return { ok: false, status: 401, headers: { get: () => null }, text: async () => 'unauthorized' };
    }
  });
  const authResp = await authBg.sendMessage({
    type: 'TRANSLATE_BATCH',
    items: [{ id: 0, text: 'One' }, { id: 1, text: 'Two' }]
  });
  assert.equal(authResp.ok, false);
  assert.equal(authResp.category, 'authentication');
  assert.equal(calls, 1);

  let googleUrl = '';
  const googleBg = loadBackground({
    initialSettings: { styleRev: 3, provider: 'google', targetLang: '简体中文', keepTerms: 'LLM, RAG' },
    fetchImpl: async (url) => {
      googleUrl = url;
      const q = new URL(url).searchParams.get('q');
      return {
        ok: true,
        text: async () => JSON.stringify([[['你好 ' + q]]])
      };
    }
  });
  const gResp = await googleBg.sendMessage({ type: 'TRANSLATE_BATCH', items: [{ id: 0, text: 'Use LLM and RAG' }] });
  assert.equal(gResp.ok, true);
  assert.equal(gResp.mode, 'google-single');
  assert.ok(googleUrl.includes('ZZTK0ZZ'));
  assert.ok(gResp.results[0].translated.includes('LLM'));
  assert.ok(gResp.results[0].translated.includes('RAG'));
});

test('content.js batches paid LLM translations with context, single cache write, and promptCacheTag prefix', async () => {
  const sentences = Array.from({ length: 12 }, (_, i) => ({
    start: i * 4,
    end: (i + 1) * 4,
    text: `Line ${i} about LLM`,
    key: `vid:auto:简体中文:deepseek:deepseek-chat:pabc:${i}:h${i}`
  }));
  const itemEls = sentences.map(() => {
    const transEl = {
      textContent: '',
      classes: new Set(['pending']),
      classList: {
        add(c) { this.owner.classes.add(c); },
        remove(c) { this.owner.classes.delete(c); },
        contains(c) { return this.owner.classes.has(c); }
      }
    };
    transEl.classList.owner = transEl;
    return {
      getBoundingClientRect() { return { top: 0, bottom: 40, height: 40 }; },
      querySelector(sel) { return sel === '.dsh-translation' ? transEl : null; },
      _transEl: transEl
    };
  });
  const sentMsgs = [];
  let storageWrites = 0;
  const storage = {};
  const timers = [];
  const schedulerCode = extractSlice(
    contentSrc,
    'function updateItemTranslation(idx)',
    '/* ---------------- 视频检测 / SPA 导航 ---------------- */'
  );
  const ctx = vm.createContext({
    mode: 'legacy',
    enabled: true,
    document: {
      hidden: false,
      title: 'Intro to RAG - YouTube',
      querySelector: () => ({ textContent: 'Intro to RAG' })
    },
    settings: {
      sourceLang: 'auto',
      targetLang: '简体中文',
      provider: 'deepseek',
      model: 'deepseek-chat',
      promptCacheTag: 'pabc',
      batchTranslateEnabled: true,
      batchSize: 8
    },
    currentVideoId: 'vid',
    listEl: { getBoundingClientRect: () => ({ top: 0, bottom: 600, height: 600 }) },
    learnListEl: null,
    itemEls,
    sentences,
    transCache: new Map([[sentences[0].key, '第0句译文']]),
    translating: new Set(),
    failedKeys: new Set(),
    retryMeta: new Map(),
    cooldownUntil: 0,
    translationGen: 1,
    MAX_INFLIGHT_TRANSLATIONS: 4,
    MAX_SENTENCE_RETRIES: 3,
    MAX_INFLIGHT_BATCHES: 2,
    URGENT_BATCH_SIZE: 4,
    BATCH_MAX_CHARS: 2000,
    BATCH_CONTEXT_WINDOW: 3,
    inflightBatches: 0,
    bottomTransEl: null,
    lastRenderKey: null,
    lastTranslateError: '',
    currentTime: () => 4.5, // active sentence index = 1 (untranslated)
    updatePanelTitle: () => {},
    Date: { now: () => 100000 },
    Math,
    Set,
    Map,
    Array,
    Number,
    String,
    setTimeout(fn) { timers.push(fn); return timers.length; },
    chrome: {
      runtime: {
        sendMessage(msg) {
          sentMsgs.push(msg);
          return Promise.resolve({
            ok: true,
            results: msg.items.map((it) => ({ id: it.id, ok: true, translated: `译:${it.id}` }))
          });
        }
      },
      storage: {
        local: {
          get(key, cb) {
            const value = { [key]: storage[key] };
            if (typeof cb === 'function') { cb(value); return; }
            return Promise.resolve(value);
          },
          set(obj, cb) {
            storageWrites += 1;
            Object.assign(storage, obj);
            if (typeof cb === 'function') cb();
            return Promise.resolve();
          }
        }
      }
    }
  });
  vm.runInContext(schedulerCode, ctx, { filename: 'content-batch-scheduler.js' });

  assert.equal(ctx.cachePrefix('vid'), 'vid:auto:简体中文:deepseek:deepseek-chat:pabc:');
  ctx.settings.promptCacheTag = '';
  assert.equal(ctx.cachePrefix('vid'), 'vid:auto:简体中文:deepseek:deepseek-chat:');
  ctx.settings.promptCacheTag = 'pabc';

  ctx.scheduleTranslations();
  for (let i = 0; i < 12; i++) {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    if (timers.length) timers.shift()();
  }

  assert.ok(sentMsgs.length >= 2);
  assert.equal(sentMsgs[0].type, 'TRANSLATE_BATCH');
  assert.equal(sentMsgs[0].items.length, 4); // urgent first chunk size
  assert.equal(sentMsgs[0].items[0].id, 1);
  assert.equal(sentMsgs[0].context.title, 'Intro to RAG');
  assert.deepEqual(
    Array.from(sentMsgs[0].context.preceding, (p) => ({ text: p.text, translated: p.translated })),
    [{ text: 'Line 0 about LLM', translated: '第0句译文' }]
  );
  assert.equal(storageWrites, sentMsgs.length); // one storage.set per batch
  assert.equal(itemEls[1]._transEl.textContent, '译:1');
  assert.equal(itemEls[11]._transEl.textContent, '译:11');
  assert.equal(ctx.inflightBatches, 0);
});

test('x-article-translate.js computes promptHash in settings signature', () => {
  assert.ok(xArticleSrc.includes('promptHash'));
  assert.ok(xArticleSrc.includes('${s.targetLang}|${s.provider}|${s.model}|${s.promptHash || \'\'}'));
});

test('background.js TEST_TRANSLATE accepts trusted extension pages in tabs and rejects untrusted senders', async () => {
  const bg = loadBackground({
    initialSettings: { styleRev: 3, provider: 'google', targetLang: '简体中文' },
    fetchImpl: async () => ({
      ok: true,
      text: async () => JSON.stringify({
        choices: [{ message: { content: '你好，世界！' } }]
      })
    })
  });
  const draftMsg = {
    type: 'TEST_TRANSLATE',
    text: 'Hello, world!',
    draft: {
      provider: 'openai',
      apiKey: 'sk-test-key',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini'
    }
  };

  const optionsTabResp = await bg.sendMessage(draftMsg, {
    id: 'ext-test-id',
    url: 'chrome-extension://ext-test-id/options.html?setupProvider=openai',
    origin: 'chrome-extension://ext-test-id',
    frameId: 0,
    tab: { id: 42 }
  });
  assert.equal(optionsTabResp.ok, true);
  assert.equal(optionsTabResp.translated, '你好，世界！');

  const popupResp = await bg.sendMessage(draftMsg, {
    id: 'ext-test-id',
    url: 'chrome-extension://ext-test-id/popup.html',
    origin: 'chrome-extension://ext-test-id',
    frameId: 0
  });
  assert.equal(popupResp.ok, true);

  const siteResp = await bg.sendMessage(draftMsg, {
    id: 'ext-test-id',
    url: 'https://www.youtube.com/watch?v=1',
    origin: 'https://www.youtube.com',
    frameId: 0,
    tab: { id: 1 }
  });
  assert.equal(siteResp.ok, false);

  const subframeResp = await bg.sendMessage(draftMsg, {
    id: 'ext-test-id',
    url: 'chrome-extension://ext-test-id/options.html',
    origin: 'chrome-extension://ext-test-id',
    frameId: 1,
    tab: { id: 42 }
  });
  assert.equal(subframeResp.ok, false);

  const forgedOriginResp = await bg.sendMessage(draftMsg, {
    id: 'ext-test-id',
    url: 'chrome-extension://ext-test-id/options.html',
    origin: 'https://evil.example',
    frameId: 0,
    tab: { id: 42 }
  });
  assert.equal(forgedOriginResp.ok, false);

  const unknownPageResp = await bg.sendMessage(draftMsg, {
    id: 'ext-test-id',
    url: 'chrome-extension://ext-test-id/other.html',
    origin: 'chrome-extension://ext-test-id',
    frameId: 0,
    tab: { id: 42 }
  });
  assert.equal(unknownPageResp.ok, false);
});

test('background.js LIST_MODELS fetches sorted models, scrubs secrets, and rejects untrusted senders', async () => {
  const seenAuth = [];
  const secretKey = 'sk-secret-value-for-models-test';
  const bg = loadBackground({
    initialSettings: { styleRev: 3, provider: 'google', targetLang: '简体中文' },
    fetchImpl: async (url, opts) => {
      seenAuth.push({ url, auth: opts.headers && opts.headers.Authorization });
      if (url === 'https://api.openai.com/v1/models') {
        return {
          ok: true,
          text: async () => JSON.stringify({
            object: 'list',
            data: [
              { id: 'gpt-4o' },
              { id: 'gpt-4o-mini' },
              { id: 'gpt-4o-mini' },
              { id: '' },
              { id: 'bad\u0000id' },
              { id: 'text-embedding-3-small' }
            ]
          })
        };
      }
      if (url === 'https://api.deepseek.com/v1/models') {
        return {
          ok: false,
          status: 401,
          headers: { get: () => null },
          text: async () => `invalid key ${secretKey}`
        };
      }
      return {
        ok: false,
        status: 404,
        headers: { get: () => null },
        text: async () => 'not found'
      };
    }
  });

  const trustedTab = {
    id: 'ext-test-id',
    url: 'chrome-extension://ext-test-id/options.html',
    origin: 'chrome-extension://ext-test-id',
    frameId: 0,
    tab: { id: 9 }
  };

  const okResp = await bg.sendMessage({
    type: 'LIST_MODELS',
    draft: { provider: 'openai', apiKey: secretKey, baseUrl: 'https://api.openai.com/v1' }
  }, trustedTab);
  assert.equal(okResp.ok, true);
  assert.equal(okResp.provider, 'openai');
  assert.deepEqual(Array.from(okResp.models), ['gpt-4o', 'gpt-4o-mini', 'text-embedding-3-small']);
  assert.equal(seenAuth[0].auth, 'Bearer ' + secretKey);

  const authErrResp = await bg.sendMessage({
    type: 'LIST_MODELS',
    draft: { provider: 'deepseek', apiKey: secretKey, baseUrl: 'https://api.deepseek.com/v1' }
  }, trustedTab);
  assert.equal(authErrResp.ok, false);
  assert.equal(authErrResp.httpStatus, 401);
  assert.equal(authErrResp.error.includes(secretKey), false);
  assert.ok(authErrResp.error.includes('[redacted]'));
  assert.ok(authErrResp.error.includes('API Key 无效或已过期'));

  const notFoundResp = await bg.sendMessage({
    type: 'LIST_MODELS',
    draft: { provider: 'custom', apiKey: secretKey, baseUrl: 'https://custom.example.com/v1' }
  }, trustedTab);
  assert.equal(notFoundResp.ok, false);
  assert.equal(notFoundResp.httpStatus, 404);
  assert.ok(notFoundResp.error.includes('/models'));

  const googleResp = await bg.sendMessage({
    type: 'LIST_MODELS',
    draft: { provider: 'google' }
  }, trustedTab);
  assert.equal(googleResp.ok, false);

  const siteResp = await bg.sendMessage({
    type: 'LIST_MODELS',
    draft: { provider: 'openai', apiKey: secretKey }
  }, {
    id: 'ext-test-id',
    url: 'https://www.youtube.com/watch?v=1',
    origin: 'https://www.youtube.com',
    frameId: 0,
    tab: { id: 1 }
  });
  assert.equal(siteResp.ok, false);
});

test('popup.js, options.js, and content.js redirect straight to options page without key modal popups', () => {
  const popupSrc = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
  const optionsSrc = fs.readFileSync(path.join(root, 'options.js'), 'utf8');
  assert.equal(popupSrc.includes('openProviderKeyModal'), false);
  assert.equal(optionsSrc.includes('openProviderKeyModal'), false);
  assert.equal(popupSrc.includes('options.html?setupProvider='), true);
  assert.ok(contentSrc.includes('openKeySetupPage(providerKey)'));
  const applyProviderSlice = extractSlice(contentSrc, 'async function applyProvider(providerKey)', 'function ensureEngineMenu()');
  assert.equal(applyProviderSlice.includes('showKeyPromptModal'), false);
  assert.equal(applyProviderSlice.includes('openKeySetupPage(providerKey)'), true);
});
