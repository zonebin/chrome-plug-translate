// options.js — 完整设置页（仅通过 storage.onChanged 同步公开状态，不向站点标签页发送密钥）。

(async function () {
  const $ = (id) => document.getElementById(id);

  const DEFAULT_TEST_TEXT = 'In this video, we will build a RAG pipeline with an LLM and evaluate token usage via the API.';
  const minBatchSize = typeof MIN_BATCH_SIZE === 'number' ? MIN_BATCH_SIZE : 4;
  const maxBatchSize = typeof MAX_BATCH_SIZE === 'number' ? MAX_BATCH_SIZE : 20;
  const maxSystemPromptLength = typeof MAX_SYSTEM_PROMPT_LENGTH === 'number' ? MAX_SYSTEM_PROMPT_LENGTH : 4000;
  const maxKeepTermsLength = typeof MAX_KEEP_TERMS_LENGTH === 'number' ? MAX_KEEP_TERMS_LENGTH : 1000;
  const defaultKeepTerms = typeof DEFAULT_KEEP_TERMS === 'string' ? DEFAULT_KEEP_TERMS : '';
  const defaultBatchSize = typeof DEFAULTS.batchSize === 'number' ? DEFAULTS.batchSize : 10;

  const els = {
    enabled: $('enabled'),
    mode: $('mode'),
    xArticleAuto: $('xArticleAuto'),
    engineSection: $('engineSection'),
    provider: $('provider'),
    apiKeyRow: $('apiKeyRow'),
    apiKeyLink: $('apiKeyLink'),
    apiKey: $('apiKey'),
    toggleApiKey: $('toggleApiKey'),
    verifyKey: $('verifyKey'),
    clearApiKey: $('clearApiKey'),
    keyStatus: $('keyStatus'),
    baseUrlRow: $('baseUrlRow'),
    baseUrl: $('baseUrl'),
    modelRow: $('modelRow'),
    model: $('model'),
    modelSelectRow: $('modelSelectRow'),
    modelSelect: $('modelSelect'),
    sourceLang: $('sourceLang'),
    targetLang: $('targetLang'),
    autoFallbackToGoogle: $('autoFallbackToGoogle'),
    testText: $('testText'),
    keepTerms: $('keepTerms'),
    keepTermsCount: $('keepTermsCount'),
    systemPrompt: $('systemPrompt'),
    loadDefaultPrompt: $('loadDefaultPrompt'),
    resetPrompt: $('resetPrompt'),
    promptPreview: $('promptPreview'),
    batchTranslateEnabled: $('batchTranslateEnabled'),
    batchSizeRow: $('batchSizeRow'),
    batchSize: $('batchSize'),
    batchSizeVal: $('batchSizeVal'),
    providerKeyBar: $('providerKeyBar')
  };

  LANGUAGES.forEach((l) => {
    const o = document.createElement('option');
    o.value = l; o.textContent = l;
    els.targetLang.appendChild(o);
  });

  let currentSettings = await getSettings();
  let prevProviderState = {
    provider: currentSettings.provider,
    apiKey: currentSettings.apiKey || '',
    baseUrl: currentSettings.baseUrl || '',
    model: currentSettings.model || ''
  };

  els.enabled.checked = currentSettings.enabled;
  els.mode.value = currentSettings.mode || 'off';
  els.xArticleAuto.checked = Boolean(currentSettings.xArticleAutoTranslate);
  els.provider.value = currentSettings.provider;
  els.apiKey.value = currentSettings.apiKey || '';
  els.baseUrl.value = currentSettings.baseUrl || '';
  els.model.value = currentSettings.model || '';
  if (els.sourceLang) els.sourceLang.value = currentSettings.sourceLang || 'auto';
  els.targetLang.value = currentSettings.targetLang;
  if (els.autoFallbackToGoogle) {
    els.autoFallbackToGoogle.checked = Boolean(currentSettings.autoFallbackToGoogle);
  }
  if (els.testText && !els.testText.value.trim()) {
    els.testText.value = DEFAULT_TEST_TEXT;
  }
  if (els.keepTerms) {
    els.keepTerms.maxLength = maxKeepTermsLength;
    els.keepTerms.value = typeof currentSettings.keepTerms === 'string'
      ? currentSettings.keepTerms
      : defaultKeepTerms;
  }
  if (els.systemPrompt) {
    els.systemPrompt.maxLength = maxSystemPromptLength;
    els.systemPrompt.value = typeof currentSettings.systemPrompt === 'string'
      ? currentSettings.systemPrompt
      : '';
  }
  if (els.batchTranslateEnabled) {
    els.batchTranslateEnabled.checked = typeof currentSettings.batchTranslateEnabled === 'boolean'
      ? currentSettings.batchTranslateEnabled
      : true;
  }
  if (els.batchSize) {
    els.batchSize.min = String(minBatchSize);
    els.batchSize.max = String(maxBatchSize);
    els.batchSize.value = String(
      clampNumber(parseInt(currentSettings.batchSize, 10), minBatchSize, maxBatchSize, defaultBatchSize)
    );
  }

  syncSliders();
  syncPromptUI();

  function syncSliders() {
    if (els.batchSize && els.batchSizeVal) {
      els.batchSizeVal.textContent = els.batchSize.value + ' 句/批';
    }
  }

  function countKeepTerms(raw) {
    if (typeof parseKeepTerms === 'function') {
      return parseKeepTerms(raw).length;
    }
    const seen = new Set();
    String(raw || '').split(/[,;，；\r\n]+/).forEach((item) => {
      const term = item.trim();
      if (term) seen.add(term.toLowerCase());
    });
    return seen.size;
  }

  function refreshKeepTermsCount() {
    if (!els.keepTermsCount || !els.keepTerms) return;
    els.keepTermsCount.textContent = countKeepTerms(els.keepTerms.value) + ' 个术语';
  }

  function refreshBatchControlState() {
    const batchEnabled = els.batchTranslateEnabled ? els.batchTranslateEnabled.checked : true;
    if (els.batchSize) {
      els.batchSize.disabled = !batchEnabled;
    }
    if (els.batchSizeRow) {
      els.batchSizeRow.classList.toggle('is-disabled', !batchEnabled);
    }
    if (els.batchSize && els.batchSizeVal) {
      els.batchSizeVal.textContent = els.batchSize.value + ' 句/批';
    }
  }

  function refreshPromptPreview() {
    if (!els.promptPreview) return;
    const draft = collect();
    const mode = draft.batchTranslateEnabled ? 'batch' : 'single';
    if (typeof buildEffectiveSystemPrompt === 'function') {
      els.promptPreview.textContent = buildEffectiveSystemPrompt(draft, { mode });
    } else {
      els.promptPreview.textContent = '（提示词预览函数尚未加载）';
    }
  }

  function syncPromptUI() {
    refreshKeepTermsCount();
    refreshBatchControlState();
    refreshPromptPreview();
  }

  if (els.keepTerms) {
    els.keepTerms.addEventListener('input', () => {
      refreshKeepTermsCount();
      refreshPromptPreview();
    });
  }
  if (els.systemPrompt) {
    els.systemPrompt.addEventListener('input', refreshPromptPreview);
  }
  if (els.targetLang) {
    els.targetLang.addEventListener('change', refreshPromptPreview);
  }
  if (els.batchTranslateEnabled) {
    els.batchTranslateEnabled.addEventListener('change', () => {
      refreshBatchControlState();
      refreshPromptPreview();
    });
  }
  if (els.batchSize) {
    els.batchSize.addEventListener('input', syncSliders);
  }
  if (els.loadDefaultPrompt) {
    els.loadDefaultPrompt.addEventListener('click', () => {
      if (!els.systemPrompt) return;
      if (typeof DEFAULT_SYSTEM_PROMPT === 'string') {
        els.systemPrompt.value = DEFAULT_SYSTEM_PROMPT;
      }
      els.systemPrompt.focus();
      refreshPromptPreview();
    });
  }
  if (els.resetPrompt) {
    els.resetPrompt.addEventListener('click', () => {
      if (els.systemPrompt) els.systemPrompt.value = '';
      if (els.keepTerms) els.keepTerms.value = defaultKeepTerms;
      syncPromptUI();
      flashSaved('已恢复默认提示词与术语，点击「保存设置」生效', false);
    });
  }

  function snapshotProviderFields() {
    return {
      provider: els.provider.value,
      apiKey: els.apiKey.value.trim(),
      baseUrl: els.baseUrl.value.trim(),
      model: els.model.value.trim()
    };
  }

  function applyProviderFields(state) {
    els.provider.value = state.provider;
    els.apiKey.value = state.apiKey || '';
    els.baseUrl.value = state.baseUrl || '';
    els.model.value = state.model || '';
    prevProviderState = {
      provider: state.provider,
      apiKey: state.apiKey || '',
      baseUrl: state.baseUrl || '',
      model: state.model || ''
    };
  }

  function getCustomBaseUrl(settings, fallbackUrl) {
    const candidate = typeof fallbackUrl === 'string' && fallbackUrl.trim()
      ? fallbackUrl.trim()
      : ((settings && (settings.customBaseUrl || (settings.provider === 'custom' ? settings.baseUrl : ''))) || '');
    return isPresetBaseUrl(candidate) ? '' : candidate;
  }

  const savedEl = $('saved');
  function flashSaved(msg, isErr) {
    savedEl.textContent = msg || '';
    savedEl.style.color = isErr ? '#ffb3b3' : '#8fd89f';
    if (!isErr && msg) {
      setTimeout(() => {
        if (savedEl.textContent === msg) savedEl.textContent = '';
      }, 2400);
    }
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  let apiKeyVisible = false;
  const modelsCache = new Map();
  let spotlightTimer = 0;

  const NON_CHAT_MODEL_RE = /(?:^|[-_/:])(?:whisper|tts|dall-e|embedding|embeddings|moderation|sora|gpt-image|chatgpt-image|babbage|davinci|audio|realtime|transcribe)(?:$|[-_/:])/i;
  const RECOMMENDED_MODELS = {
    openai: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o', 'gpt-4.1', 'gpt-5-mini', 'gpt-5'],
    deepseek: ['deepseek-chat', 'deepseek-reasoner']
  };

  function renderEyeIcon(visible) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    const defs = visible
      ? [
          { d: 'M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94' },
          { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.16 3.19' },
          { d: 'M1 1l22 22' },
          { d: 'M14.12 14.12a3 3 0 1 1-4.24-4.24' }
        ]
      : [
          { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' },
          { tag: 'circle', cx: '12', cy: '12', r: '3' }
        ];
    defs.forEach((def) => {
      const el = document.createElementNS(SVG_NS, def.tag || 'path');
      Object.keys(def).forEach((k) => {
        if (k !== 'tag') el.setAttribute(k, def[k]);
      });
      svg.appendChild(el);
    });
    return svg;
  }

  function syncEyeToggle() {
    if (!els.toggleApiKey || !els.apiKey) return;
    els.apiKey.type = apiKeyVisible ? 'text' : 'password';
    els.toggleApiKey.setAttribute('aria-pressed', apiKeyVisible ? 'true' : 'false');
    els.toggleApiKey.setAttribute('aria-label', apiKeyVisible ? '隐藏 API Key' : '显示 API Key');
    els.toggleApiKey.textContent = '';
    els.toggleApiKey.appendChild(renderEyeIcon(apiKeyVisible));
  }

  function setKeyStatus(text, kind) {
    if (!els.keyStatus) return;
    els.keyStatus.textContent = text || '';
    els.keyStatus.className = 'field-status' + (kind ? ` is-${kind}` : '');
  }

  function spotlightInput(targetEl) {
    if (!targetEl) return;
    if (spotlightTimer) clearTimeout(spotlightTimer);
    els.apiKey.classList.remove('is-spotlight');
    els.baseUrl.classList.remove('is-spotlight');
    targetEl.classList.add('is-spotlight');
    spotlightTimer = setTimeout(() => {
      targetEl.classList.remove('is-spotlight');
      spotlightTimer = 0;
    }, 1800);
  }

  function focusKeyInput(shouldScroll) {
    const p = els.provider.value;
    if (!isPaidProvider(p)) return;
    const needsBaseUrl = p === 'custom' && !normalizeEndpointOrigin(els.baseUrl.value);
    const target = needsBaseUrl ? els.baseUrl : els.apiKey;
    if (shouldScroll && els.engineSection && typeof els.engineSection.scrollIntoView === 'function') {
      els.engineSection.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    if (target) {
      target.focus();
      if (typeof target.select === 'function' && target.value) target.select();
      spotlightInput(target);
    }
  }

  function getCacheKey(provider, baseUrl) {
    return `${provider}|${String(baseUrl || '').trim().replace(/\/+$/, '')}`;
  }

  function sortModelsForProvider(provider, models) {
    const preferred = RECOMMENDED_MODELS[provider] || [];
    const prefRank = new Map(preferred.map((id, idx) => [id, idx]));
    const primary = [];
    const secondary = [];
    models.forEach((id) => {
      if (provider === 'openai' && NON_CHAT_MODEL_RE.test(id)) {
        secondary.push(id);
      } else {
        primary.push(id);
      }
    });
    primary.sort((a, b) => {
      const ra = prefRank.has(a) ? prefRank.get(a) : Number.MAX_SAFE_INTEGER;
      const rb = prefRank.has(b) ? prefRank.get(b) : Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return a.localeCompare(b);
    });
    secondary.sort((a, b) => a.localeCompare(b));
    return { primary, secondary };
  }

  function syncModelSelectValue() {
    if (!els.modelSelect || els.modelSelect.disabled) return;
    const currentModel = els.model.value.trim();
    const hasOption = Array.from(els.modelSelect.options).some((opt) => opt.value === currentModel);
    els.modelSelect.value = hasOption ? currentModel : '';
  }

  function renderModelSelect(provider, models, placeholderText) {
    if (!els.modelSelect) return;
    els.modelSelect.textContent = '';
    if (!Array.isArray(models) || models.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = placeholderText || '点击上方按钮加载可用模型';
      els.modelSelect.appendChild(opt);
      els.modelSelect.disabled = true;
      return;
    }
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = `请选择模型（共 ${models.length} 个）`;
    els.modelSelect.appendChild(placeholder);

    const { primary, secondary } = sortModelsForProvider(provider, models);
    if (secondary.length > 0 && primary.length > 0) {
      const mainGroup = document.createElement('optgroup');
      mainGroup.label = '常用 / 对话模型';
      primary.forEach((id) => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = id;
        mainGroup.appendChild(opt);
      });
      const otherGroup = document.createElement('optgroup');
      otherGroup.label = '其他模型';
      secondary.forEach((id) => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = id;
        otherGroup.appendChild(opt);
      });
      els.modelSelect.append(mainGroup, otherGroup);
    } else {
      primary.concat(secondary).forEach((id) => {
        const opt = document.createElement('option');
        opt.value = id;
        opt.textContent = id;
        els.modelSelect.appendChild(opt);
      });
    }
    els.modelSelect.disabled = false;
    syncModelSelectValue();
  }

  function syncEngineFieldVisibility() {
    const p = els.provider.value;
    const paid = isPaidProvider(p);
    const isCustom = p === 'custom';
    const preset = PROVIDERS[p] || {};

    [els.apiKeyRow, els.baseUrlRow, els.modelRow, els.modelSelectRow].forEach((row) => {
      if (row) row.hidden = !paid;
    });
    if (els.baseUrl) {
      els.baseUrl.readOnly = !isCustom;
      els.baseUrl.classList.toggle('is-readonly', !isCustom);
      els.baseUrl.placeholder = isCustom ? 'https://api.example.com/v1' : (preset.baseUrl || '');
    }
    if (els.model) {
      els.model.placeholder = isCustom ? 'gpt-4o-mini / qwen-plus' : (preset.model || '');
    }
    if (els.apiKey) {
      els.apiKey.placeholder = preset.keyPlaceholder || 'sk-...';
    }
    if (els.apiKeyLink) {
      if (paid && preset.keyUrl && /^https:\/\//.test(preset.keyUrl)) {
        els.apiKeyLink.href = preset.keyUrl;
        els.apiKeyLink.textContent = `获取 ${getProviderShortLabel(p)} API Key ↗`;
        els.apiKeyLink.hidden = false;
      } else {
        els.apiKeyLink.hidden = true;
      }
    }
    if (els.clearApiKey) {
      const hasSaved = Boolean(currentSettings.apiKeys && currentSettings.apiKeys[p]);
      els.clearApiKey.hidden = !(paid && hasSaved);
    }
  }

  function restoreModelsForCurrentDraft(preserveStatus) {
    const p = els.provider.value;
    if (!isPaidProvider(p)) {
      renderModelSelect(p, [], '');
      if (!preserveStatus) setKeyStatus('', '');
      return;
    }
    const cacheKey = getCacheKey(p, els.baseUrl.value);
    const cached = modelsCache.get(cacheKey);
    const keyNow = els.apiKey.value.trim();
    if (cached && cached.apiKey === keyNow) {
      renderModelSelect(p, cached.models);
      if (!preserveStatus) {
        setKeyStatus(`Key 有效 · 已加载 ${cached.models.length} 个可用模型，可在下方选择或直接输入。`, 'success');
      }
    } else {
      renderModelSelect(p, []);
      if (!preserveStatus) {
        setKeyStatus('', '');
      }
    }
  }

  // 重新覆盖 refreshKeyBar 回调：点击状态栏按钮直接聚焦页面内输入框，不再弹出模态窗口。
  function refreshKeyBar() {
    const p = els.provider.value;
    const draftKey = els.apiKey.value.trim();
    const storedHasKey = hasProviderKey(currentSettings, p);
    const configured = isPaidProvider(p)
      ? Boolean(draftKey || (p === currentSettings.provider ? false : storedHasKey))
      : true;
    const baseUrl = p === 'custom'
      ? getCustomBaseUrl(currentSettings, els.baseUrl.value)
      : ((PROVIDERS[p] && PROVIDERS[p].baseUrl) || '');
    KeyModal.renderProviderKeyBar(els.providerKeyBar, p, configured, baseUrl, () => {
      focusKeyInput(false);
    });
    syncEngineFieldVisibility();
  }

  if (els.toggleApiKey) {
    els.toggleApiKey.addEventListener('click', () => {
      apiKeyVisible = !apiKeyVisible;
      syncEyeToggle();
    });
  }

  if (els.modelSelect) {
    els.modelSelect.addEventListener('change', () => {
      if (els.modelSelect.value) {
        els.model.value = els.modelSelect.value;
      }
    });
  }
  if (els.model) {
    els.model.addEventListener('input', syncModelSelectValue);
  }

  if (els.verifyKey) {
    els.verifyKey.addEventListener('click', async () => {
      const draft = collect();
      if (!isPaidProvider(draft.provider)) {
        setKeyStatus('Google 翻译无需 API Key，也不支持获取模型列表。', 'info');
        return;
      }
      if (draft.provider === 'custom') {
        const perm = await ensurePermissionForCustom(draft);
        if (!perm.ok) {
          setKeyStatus('验证失败：' + perm.error, 'error');
          focusKeyInput(false);
          return;
        }
      }
      if (!draft.apiKey) {
        setKeyStatus(`请先填写 ${getProviderShortLabel(draft.provider)} 的 API Key。`, 'error');
        focusKeyInput(false);
        return;
      }
      els.verifyKey.disabled = true;
      const origLabel = els.verifyKey.textContent;
      els.verifyKey.textContent = '验证中…';
      setKeyStatus('正在验证 Key 并获取可用模型…', 'info');
      try {
        const resp = await chrome.runtime.sendMessage({
          type: 'LIST_MODELS',
          draft: {
            provider: draft.provider,
            apiKey: draft.apiKey,
            baseUrl: draft.baseUrl
          }
        });
        if (resp && resp.ok && Array.isArray(resp.models)) {
          const cacheKey = getCacheKey(draft.provider, draft.baseUrl);
          modelsCache.set(cacheKey, { apiKey: draft.apiKey, models: resp.models });
          const { primary, secondary } = sortModelsForProvider(draft.provider, resp.models);
          const ordered = primary.concat(secondary);
          renderModelSelect(draft.provider, resp.models);
          if (!els.model.value.trim() && ordered.length > 0) {
            els.model.value = ordered[0];
            syncModelSelectValue();
          }
          setKeyStatus(`Key 有效 · 已加载 ${resp.models.length} 个可用模型，请在下方选择或直接输入，然后点击「保存设置」。`, 'success');
        } else {
          const errMsg = (resp && resp.error) || '未知错误';
          const fallbackHint = resp && resp.httpStatus === 404
            ? '（你仍可手动输入模型名称，再点击下方「测试翻译」验证 Key）'
            : '';
          renderModelSelect(draft.provider, []);
          setKeyStatus('验证失败：' + errMsg + fallbackHint, 'error');
        }
      } catch (e) {
        renderModelSelect(draft.provider, []);
        setKeyStatus('验证失败：' + (e && e.message ? e.message : String(e)), 'error');
      } finally {
        els.verifyKey.disabled = false;
        els.verifyKey.textContent = origLabel;
      }
    });
  }

  if (els.clearApiKey) {
    els.clearApiKey.addEventListener('click', async () => {
      const target = els.provider.value;
      if (!isPaidProvider(target)) return;
      const patch = { apiKeys: { [target]: '' } };
      if (currentSettings.provider === target) patch.apiKey = '';
      currentSettings = await saveSettings(patch);
      if (els.provider.value === target) {
        els.apiKey.value = '';
        prevProviderState.apiKey = '';
      }
      modelsCache.delete(getCacheKey(target, els.baseUrl.value));
      renderModelSelect(target, []);
      refreshKeyBar();
      setKeyStatus(`已清除 ${getProviderShortLabel(target)} 的 API Key。`, 'info');
      flashSaved(`已清除 ${getProviderShortLabel(target)} 的 API Key`, false);
    });
  }

  els.apiKey.addEventListener('input', () => {
    if (els.provider.value === prevProviderState.provider) {
      prevProviderState.apiKey = els.apiKey.value.trim();
    }
    restoreModelsForCurrentDraft(true);
    const p = els.provider.value;
    const cached = modelsCache.get(getCacheKey(p, els.baseUrl.value));
    if (cached && cached.apiKey !== els.apiKey.value.trim()) {
      setKeyStatus('Key 已修改，请点击「验证并获取模型」重新验证。', 'info');
    } else if (!els.apiKey.value.trim() && isPaidProvider(p)) {
      setKeyStatus('', '');
    }
    refreshKeyBar();
  });
  els.baseUrl.addEventListener('input', () => {
    if (els.provider.value === prevProviderState.provider) {
      prevProviderState.baseUrl = els.baseUrl.value.trim();
    }
    restoreModelsForCurrentDraft(false);
    refreshKeyBar();
  });

  // 切换引擎时套用对应字段与已存密钥，不弹出模态窗口。
  els.provider.addEventListener('change', async () => {
    const nextProvider = els.provider.value;
    const preset = PROVIDERS[nextProvider];
    if (nextProvider === 'custom') {
      const customUrl = getCustomBaseUrl(currentSettings, '');
      const customModel = currentSettings.customModel || (currentSettings.provider === 'custom' ? (currentSettings.model || '') : '');
      els.baseUrl.value = customUrl;
      els.model.value = customModel;
      els.apiKey.value = (currentSettings.apiKeys && currentSettings.apiKeys.custom) || '';
    } else if (preset) {
      els.baseUrl.value = preset.baseUrl;
      els.model.value = (currentSettings.provider === nextProvider && currentSettings.model)
        ? currentSettings.model
        : preset.model;
      els.apiKey.value = isPaidProvider(nextProvider)
        ? ((currentSettings.apiKeys && currentSettings.apiKeys[nextProvider]) || '')
        : '';
    }
    prevProviderState = snapshotProviderFields();
    refreshKeyBar();
    restoreModelsForCurrentDraft(false);

    if (isPaidProvider(nextProvider)) {
      const hasKey = Boolean(els.apiKey.value.trim());
      const needsBaseUrl = nextProvider === 'custom' && !normalizeEndpointOrigin(els.baseUrl.value);
      if (!hasKey || needsBaseUrl) {
        setKeyStatus(
          needsBaseUrl
            ? `请先填写自定义接口的 API Base URL、模型名称与 API Key。`
            : `请在此处填入 ${getProviderShortLabel(nextProvider)} 的 API Key，然后点击「验证并获取模型」。`,
          'info'
        );
        focusKeyInput(false);
      }
    }
  });

  function collect() {
    const patch = {
      enabled: els.enabled.checked,
      mode: els.mode.value,
      xArticleAutoTranslate: els.xArticleAuto.checked,
      autoFallbackToGoogle: els.autoFallbackToGoogle ? els.autoFallbackToGoogle.checked : false,
      provider: els.provider.value,
      apiKey: els.apiKey.value.trim(),
      baseUrl: els.baseUrl.value.trim(),
      model: els.model.value.trim(),
      sourceLang: els.sourceLang ? els.sourceLang.value : 'auto',
      targetLang: els.targetLang.value,
      systemPrompt: els.systemPrompt ? els.systemPrompt.value.trim().slice(0, maxSystemPromptLength) : '',
      keepTerms: els.keepTerms ? els.keepTerms.value.trim().slice(0, maxKeepTermsLength) : defaultKeepTerms,
      batchTranslateEnabled: els.batchTranslateEnabled ? els.batchTranslateEnabled.checked : true,
      batchSize: els.batchSize
        ? clampNumber(parseInt(els.batchSize.value, 10), minBatchSize, maxBatchSize, defaultBatchSize)
        : defaultBatchSize
    };
    if (patch.mode === 'off') patch.enabled = false;
    if (patch.provider !== 'custom') {
      const p = PROVIDERS[patch.provider];
      patch.baseUrl = p.baseUrl;
      if (!patch.model) patch.model = p.model;
    }
    return patch;
  }

  async function ensurePermissionForCustom(patch) {
    if (patch.provider !== 'custom') return { ok: true };
    const origin = normalizeEndpointOrigin(patch.baseUrl);
    if (!origin) {
      return { ok: false, error: '自定义 API 地址无效（仅允许 HTTPS 或 localhost/127.0.0.1 HTTP）' };
    }
    const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
    if (!granted) {
      return { ok: false, error: '已拒绝自定义主机权限: ' + origin };
    }
    return { ok: true };
  }

  $('save').addEventListener('click', async () => {
    const patch = collect();
    if (isPaidProvider(patch.provider)) {
      const needsBaseUrl = patch.provider === 'custom' && !normalizeEndpointOrigin(patch.baseUrl);
      if (!patch.apiKey || needsBaseUrl) {
        const msg = needsBaseUrl
          ? '请先填写有效的自定义 API Base URL'
          : `请先填写 ${getProviderShortLabel(patch.provider)} 的 API Key`;
        flashSaved(msg, true);
        setKeyStatus(msg, 'error');
        focusKeyInput(true);
        return;
      }
    }
    const perm = await ensurePermissionForCustom(patch);
    if (!perm.ok) {
      flashSaved(perm.error, true);
      return;
    }
    currentSettings = await saveSettings(patch);
    applyProviderFields({
      provider: currentSettings.provider,
      apiKey: currentSettings.apiKey,
      baseUrl: currentSettings.baseUrl,
      model: currentSettings.model
    });
    if (els.keepTerms) {
      els.keepTerms.value = typeof currentSettings.keepTerms === 'string'
        ? currentSettings.keepTerms
        : defaultKeepTerms;
    }
    if (els.systemPrompt) {
      els.systemPrompt.value = typeof currentSettings.systemPrompt === 'string'
        ? currentSettings.systemPrompt
        : '';
    }
    if (els.batchTranslateEnabled) {
      els.batchTranslateEnabled.checked = typeof currentSettings.batchTranslateEnabled === 'boolean'
        ? currentSettings.batchTranslateEnabled
        : true;
    }
    if (els.batchSize) {
      els.batchSize.value = String(
        clampNumber(parseInt(currentSettings.batchSize, 10), minBatchSize, maxBatchSize, defaultBatchSize)
      );
    }
    syncPromptUI();
    refreshKeyBar();
    flashSaved('已保存 ✓', false);
  });

  const testResultEl = $('testResult');
  $('test').addEventListener('click', async () => {
    // 测试仅使用内存草稿，不先保存，避免测试失败或限流污染已保存的首选引擎。
    const draft = collect();
    const perm = await ensurePermissionForCustom(draft);
    if (!perm.ok) {
      testResultEl.textContent = '失败: ' + perm.error;
      testResultEl.style.color = '#ffb3b3';
      return;
    }
    testResultEl.textContent = '测试中…';
    testResultEl.style.color = '#9a9a9a';
    const testText = (els.testText && els.testText.value.trim()) || DEFAULT_TEST_TEXT;
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'TEST_TRANSLATE',
        text: testText,
        draft
      });
      if (resp && resp.ok) {
        const suffix = resp.provider && resp.provider.fellBack
          ? `（原引擎 ${resp.provider.requestedProviderId} 因 ${resp.provider.fallbackReason} 回退至 ${resp.provider.effectiveProviderId}）`
          : '';
        testResultEl.textContent = '成功: ' + resp.translated + suffix;
        testResultEl.style.color = '#8fd89f';
      } else {
        testResultEl.textContent = '失败: ' + (resp && resp.error || '未知错误');
        testResultEl.style.color = '#ffb3b3';
      }
    } catch (e) {
      testResultEl.textContent = '失败: ' + String(e);
      testResultEl.style.color = '#ffb3b3';
    }
  });

  syncEyeToggle();
  refreshKeyBar();
  restoreModelsForCurrentDraft(false);

  // 支持从 popup 或 YouTube 引擎菜单直达设置页：options.html?setupProvider=<provider>
  const setupParam = new URLSearchParams(window.location.search).get('setupProvider');
  if (setupParam && isPaidProvider(setupParam)) {
    if (window.history && typeof window.history.replaceState === 'function') {
      window.history.replaceState(null, '', window.location.pathname);
    }
    const preset = PROVIDERS[setupParam];
    if (setupParam === 'custom') {
      els.provider.value = 'custom';
      els.baseUrl.value = getCustomBaseUrl(currentSettings, '');
      els.model.value = currentSettings.customModel || (currentSettings.provider === 'custom' ? (currentSettings.model || '') : '');
      els.apiKey.value = (currentSettings.apiKeys && currentSettings.apiKeys.custom) || '';
    } else if (preset) {
      els.provider.value = setupParam;
      els.baseUrl.value = preset.baseUrl;
      els.model.value = (currentSettings.provider === setupParam && currentSettings.model)
        ? currentSettings.model
        : preset.model;
      els.apiKey.value = (currentSettings.apiKeys && currentSettings.apiKeys[setupParam]) || '';
    }
    prevProviderState = snapshotProviderFields();
    refreshKeyBar();
    restoreModelsForCurrentDraft(false);
    const needsBaseUrl = setupParam === 'custom' && !normalizeEndpointOrigin(els.baseUrl.value);
    const hasKey = Boolean(els.apiKey.value.trim());
    setKeyStatus(
      needsBaseUrl
        ? '请在此处填写自定义接口的 API Base URL 与 API Key，验证后选择模型。'
        : (hasKey
            ? `已定位到 ${getProviderShortLabel(setupParam)} 配置，可点击「验证并获取模型」切换模型或测试 Key。`
            : `请在此处填入 ${getProviderShortLabel(setupParam)} 的 API Key，点击「验证并获取模型」即可校验并选择模型。`),
      'info'
    );
    focusKeyInput(true);
  }
})();
