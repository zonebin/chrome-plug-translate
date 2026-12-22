// options.js — 完整设置页（仅通过 storage.onChanged 同步公开状态，不向站点标签页发送密钥）。

(async function () {
  const $ = (id) => document.getElementById(id);

  const els = {
    enabled: $('enabled'),
    mode: $('mode'),
    xArticleAuto: $('xArticleAuto'),
    provider: $('provider'),
    apiKey: $('apiKey'),
    baseUrl: $('baseUrl'),
    model: $('model'),
    sourceLang: $('sourceLang'),
    targetLang: $('targetLang'),
    autoFallbackToGoogle: $('autoFallbackToGoogle'),
    showOriginal: $('showOriginal'),
    showTranslation: $('showTranslation'),
    fontSize: $('fontSize'),
    fontSizeVal: $('fontSizeVal'),
    originalColor: $('originalColor'),
    translationColor: $('translationColor'),
    backgroundOpacity: $('backgroundOpacity'),
    backgroundOpacityVal: $('backgroundOpacityVal'),
    bottomOffset: $('bottomOffset')
  };

  LANGUAGES.forEach((l) => {
    const o = document.createElement('option');
    o.value = l; o.textContent = l;
    els.targetLang.appendChild(o);
  });

  const settings = await getSettings();

  els.enabled.checked = settings.enabled;
  els.mode.value = settings.mode || 'off';
  els.xArticleAuto.checked = Boolean(settings.xArticleAutoTranslate);
  els.provider.value = settings.provider;
  els.apiKey.value = settings.apiKey || '';
  els.baseUrl.value = settings.baseUrl || '';
  els.model.value = settings.model || '';
  if (els.sourceLang) els.sourceLang.value = settings.sourceLang || 'auto';
  els.targetLang.value = settings.targetLang;
  if (els.autoFallbackToGoogle) {
    els.autoFallbackToGoogle.checked = Boolean(settings.autoFallbackToGoogle);
  }
  els.showOriginal.checked = settings.showOriginal;
  els.showTranslation.checked = settings.showTranslation;
  els.fontSize.value = settings.fontSize;
  els.originalColor.value = settings.originalColor;
  els.translationColor.value = settings.translationColor;
  els.backgroundOpacity.value = Math.round(settings.backgroundOpacity * 100);
  els.bottomOffset.value = settings.bottomOffset;

  syncSliders();

  function syncSliders() {
    els.fontSizeVal.textContent = els.fontSize.value + 'px';
    els.backgroundOpacityVal.textContent = els.backgroundOpacity.value + '%';
  }
  els.fontSize.addEventListener('input', syncSliders);
  els.backgroundOpacity.addEventListener('input', syncSliders);

  // 切换引擎时自动套用预置 baseUrl / model（仅当用户未手动改过 custom）
  els.provider.addEventListener('change', () => {
    const p = PROVIDERS[els.provider.value];
    if (p && els.provider.value !== 'custom') {
      els.baseUrl.value = p.baseUrl;
      els.model.value = p.model;
    }
  });

  function collect() {
    const parsedBottom = parseInt(els.bottomOffset.value, 10);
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
      showOriginal: els.showOriginal.checked,
      showTranslation: els.showTranslation.checked,
      fontSize: clampNumber(parseInt(els.fontSize.value, 10), 14, 36, DEFAULTS.fontSize),
      originalColor: els.originalColor.value,
      translationColor: els.translationColor.value,
      backgroundOpacity: clampNumber(parseInt(els.backgroundOpacity.value, 10) / 100, 0, 1, DEFAULTS.backgroundOpacity),
      bottomOffset: Number.isFinite(parsedBottom)
        ? clampNumber(parsedBottom, 0, 200, DEFAULTS.bottomOffset)
        : DEFAULTS.bottomOffset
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

  const savedEl = $('saved');
  $('save').addEventListener('click', async () => {
    const patch = collect();
    const perm = await ensurePermissionForCustom(patch);
    if (!perm.ok) {
      savedEl.textContent = perm.error;
      savedEl.style.color = '#ffb3b3';
      return;
    }
    await saveSettings(patch);
    savedEl.textContent = '已保存 ✓';
    savedEl.style.color = '#8fd89f';
    setTimeout(() => { savedEl.textContent = ''; }, 2000);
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
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'TEST_TRANSLATE',
        text: 'Hello, how are you doing today?',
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
})();
