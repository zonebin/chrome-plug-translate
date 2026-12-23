// popup.js — 快捷控制与字幕显示实时调整（不向站点标签页发送密钥）。

(async function () {
  const toggleEl = document.getElementById('toggle');
  const xArticleAutoEl = document.getElementById('xArticleAuto');
  const statusEl = document.getElementById('status');
  const providerEl = document.getElementById('provider');
  const providerKeyBarEl = document.getElementById('providerKeyBar');
  const targetLangEl = document.getElementById('targetLang');
  const modeEl = document.getElementById('mode');
  const tabGeneralEl = document.getElementById('tabGeneral');
  const tabDisplayEl = document.getElementById('tabDisplay');
  const panelGeneralEl = document.getElementById('panelGeneral');
  const panelDisplayEl = document.getElementById('panelDisplay');
  const openDisplayTabEl = document.getElementById('openDisplayTab');
  const displaySummaryEl = document.getElementById('displaySummary');

  // 字幕显示控件
  const showOriginalEl = document.getElementById('showOriginal');
  const showTranslationEl = document.getElementById('showTranslation');
  const fontSizeEl = document.getElementById('fontSize');
  const fontSizeValEl = document.getElementById('fontSizeVal');
  const backgroundOpacityEl = document.getElementById('backgroundOpacity');
  const backgroundOpacityValEl = document.getElementById('backgroundOpacityVal');
  const bottomOffsetEl = document.getElementById('bottomOffset');
  const bottomOffsetRangeEl = document.getElementById('bottomOffsetRange');
  const originalColorEl = document.getElementById('originalColor');
  const originalColorHexEl = document.getElementById('originalColorHex');
  const translationColorEl = document.getElementById('translationColor');
  const translationColorHexEl = document.getElementById('translationColorHex');
  const resetDisplayEl = document.getElementById('resetDisplay');

  // 预览元素
  const previewBoxEl = document.getElementById('previewBox');
  const previewOrigEl = document.getElementById('previewOrig');
  const previewTransEl = document.getElementById('previewTrans');

  let activeTab = 'general';
  let displaySaveTimer = 0;
  let lastLocalDisplayEditAt = 0;

  // 填语言下拉
  LANGUAGES.forEach((l) => {
    const o = document.createElement('option');
    o.value = l; o.textContent = l;
    targetLangEl.appendChild(o);
  });

  let currentSettings = await getSettings();
  let prevProvider = currentSettings.provider;

  toggleEl.checked = currentSettings.enabled;
  if (xArticleAutoEl) xArticleAutoEl.checked = Boolean(currentSettings.xArticleAutoTranslate);
  providerEl.value = currentSettings.provider;
  targetLangEl.value = currentSettings.targetLang;
  modeEl.value = currentSettings.mode || 'legacy';
  applyDisplayToControls(currentSettings);
  setStatus(currentSettings.enabled ? '已开启' : '已关闭', false);
  refreshKeyBar(providerEl.value);

  function setStatus(msg, isErr) {
    statusEl.textContent = msg || '';
    statusEl.style.color = isErr ? '#ffb3b3' : '#8fd89f';
  }

  function switchTab(nextTab, shouldFocus) {
    activeTab = nextTab === 'display' ? 'display' : 'general';
    const isDisplay = activeTab === 'display';
    tabGeneralEl.classList.toggle('is-active', !isDisplay);
    tabGeneralEl.setAttribute('aria-selected', isDisplay ? 'false' : 'true');
    tabGeneralEl.tabIndex = isDisplay ? -1 : 0;

    tabDisplayEl.classList.toggle('is-active', isDisplay);
    tabDisplayEl.setAttribute('aria-selected', isDisplay ? 'true' : 'false');
    tabDisplayEl.tabIndex = isDisplay ? 0 : -1;

    panelGeneralEl.hidden = isDisplay;
    panelGeneralEl.classList.toggle('is-active', !isDisplay);
    panelDisplayEl.hidden = !isDisplay;
    panelDisplayEl.classList.toggle('is-active', isDisplay);

    if (shouldFocus) {
      (isDisplay ? tabDisplayEl : tabGeneralEl).focus();
    }
  }

  tabGeneralEl.addEventListener('click', () => switchTab('general', false));
  tabDisplayEl.addEventListener('click', () => switchTab('display', false));
  if (openDisplayTabEl) {
    openDisplayTabEl.addEventListener('click', () => switchTab('display', false));
  }
  [tabGeneralEl, tabDisplayEl].forEach((btn) => {
    btn.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        switchTab(activeTab === 'general' ? 'display' : 'general', true);
      }
    });
  });

  function collectDisplayPatch() {
    const parsedOffset = parseInt(bottomOffsetEl.value, 10);
    const bottomOffset = Number.isFinite(parsedOffset)
      ? Math.round(clampNumber(parsedOffset, 0, 200, DEFAULTS.bottomOffset))
      : DEFAULTS.bottomOffset;
    return {
      showOriginal: showOriginalEl.checked,
      showTranslation: showTranslationEl.checked,
      fontSize: Math.round(clampNumber(parseInt(fontSizeEl.value, 10), 14, 36, DEFAULTS.fontSize)),
      originalColor: HEX_COLOR_RE.test(originalColorEl.value) ? originalColorEl.value : DEFAULTS.originalColor,
      translationColor: HEX_COLOR_RE.test(translationColorEl.value) ? translationColorEl.value : DEFAULTS.translationColor,
      backgroundOpacity: clampNumber(parseInt(backgroundOpacityEl.value, 10) / 100, 0, 1, DEFAULTS.backgroundOpacity),
      bottomOffset
    };
  }

  function refreshDisplayPreview() {
    const d = collectDisplayPatch();
    const pct = Math.round(d.backgroundOpacity * 100);

    fontSizeValEl.textContent = d.fontSize + 'px';
    backgroundOpacityValEl.textContent = pct + '%';
    originalColorHexEl.textContent = d.originalColor.toUpperCase();
    translationColorHexEl.textContent = d.translationColor.toUpperCase();
    bottomOffsetRangeEl.value = String(d.bottomOffset);

    const labelMode = (d.showOriginal && d.showTranslation)
      ? '双语'
      : (d.showOriginal ? '仅原文' : (d.showTranslation ? '仅译文' : '已隐藏'));
    if (displaySummaryEl) {
      displaySummaryEl.textContent = `${labelMode} · ${d.fontSize}px · 不透明度 ${pct}%`;
    }

    if (previewBoxEl) {
      previewBoxEl.style.background = `rgba(12, 12, 14, ${d.backgroundOpacity})`;
      previewBoxEl.style.marginBottom = Math.min(28, Math.round(d.bottomOffset * 0.14)) + 'px';
      previewBoxEl.classList.toggle('is-hidden', !d.showOriginal && !d.showTranslation);
    }
    if (previewOrigEl) {
      previewOrigEl.hidden = !d.showOriginal;
      previewOrigEl.style.color = d.originalColor;
      previewOrigEl.style.fontSize = Math.round(d.fontSize * 0.62) + 'px';
    }
    if (previewTransEl) {
      previewTransEl.hidden = !d.showTranslation;
      previewTransEl.style.color = d.translationColor;
      previewTransEl.style.fontSize = Math.max(9, Math.round(d.fontSize * 0.62 * 0.84)) + 'px';
    }
  }

  function applyDisplayToControls(s) {
    showOriginalEl.checked = s.showOriginal !== false;
    showTranslationEl.checked = s.showTranslation !== false;
    fontSizeEl.value = String(clampNumber(s.fontSize, 14, 36, DEFAULTS.fontSize));
    backgroundOpacityEl.value = String(Math.round(clampNumber(s.backgroundOpacity, 0, 1, DEFAULTS.backgroundOpacity) * 100));
    const offset = Math.round(clampNumber(s.bottomOffset, 0, 200, DEFAULTS.bottomOffset));
    bottomOffsetEl.value = String(offset);
    bottomOffsetRangeEl.value = String(offset);
    originalColorEl.value = HEX_COLOR_RE.test(s.originalColor) ? s.originalColor : DEFAULTS.originalColor;
    translationColorEl.value = HEX_COLOR_RE.test(s.translationColor) ? s.translationColor : DEFAULTS.translationColor;
    refreshDisplayPreview();
  }

  async function commitDisplayPatch(immediate) {
    lastLocalDisplayEditAt = Date.now();
    refreshDisplayPreview();
    if (displaySaveTimer) {
      clearTimeout(displaySaveTimer);
      displaySaveTimer = 0;
    }
    const runSave = async () => {
      const patch = collectDisplayPatch();
      try {
        currentSettings = await saveSettings(patch);
        setStatus('字幕样式已实时应用', false);
      } catch (e) {
        setStatus('应用失败：' + (e && e.message ? e.message : String(e)), true);
      }
    };
    if (immediate) {
      await runSave();
    } else {
      displaySaveTimer = setTimeout(() => {
        displaySaveTimer = 0;
        runSave();
      }, 60);
    }
  }

  showOriginalEl.addEventListener('change', () => commitDisplayPatch(true));
  showTranslationEl.addEventListener('change', () => commitDisplayPatch(true));
  fontSizeEl.addEventListener('input', () => commitDisplayPatch(false));
  backgroundOpacityEl.addEventListener('input', () => commitDisplayPatch(false));
  originalColorEl.addEventListener('input', () => commitDisplayPatch(false));
  translationColorEl.addEventListener('input', () => commitDisplayPatch(false));
  bottomOffsetRangeEl.addEventListener('input', () => {
    bottomOffsetEl.value = bottomOffsetRangeEl.value;
    commitDisplayPatch(false);
  });
  bottomOffsetEl.addEventListener('input', () => {
    const parsed = parseInt(bottomOffsetEl.value, 10);
    if (Number.isFinite(parsed)) {
      const clamped = Math.round(clampNumber(parsed, 0, 200, DEFAULTS.bottomOffset));
      bottomOffsetRangeEl.value = String(clamped);
      commitDisplayPatch(false);
    }
  });
  bottomOffsetEl.addEventListener('blur', () => {
    const parsed = parseInt(bottomOffsetEl.value, 10);
    bottomOffsetEl.value = String(Math.round(clampNumber(parsed, 0, 200, DEFAULTS.bottomOffset)));
    commitDisplayPatch(true);
  });

  if (resetDisplayEl) {
    resetDisplayEl.addEventListener('click', async () => {
      applyDisplayToControls(DEFAULTS);
      await commitDisplayPatch(true);
      setStatus('已恢复默认字幕外观', false);
    });
  }

  // 若用户在 YouTube 页通过快捷键改了字号，弹窗同步刷新
  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings || !changes.settings.newValue) return;
      if (Date.now() - lastLocalDisplayEditAt < 400) return;
      currentSettings = sanitizeSettings(changes.settings.newValue);
      applyDisplayToControls(currentSettings);
    });
  }

  function getCustomBaseUrl(settings) {
    if (!settings) return '';
    if (settings.customBaseUrl && !isPresetBaseUrl(settings.customBaseUrl)) {
      return settings.customBaseUrl;
    }
    return settings.provider === 'custom' && !isPresetBaseUrl(settings.baseUrl)
      ? (settings.baseUrl || '')
      : '';
  }

  function refreshKeyBar(provider) {
    const p = provider || providerEl.value;
    const configured = hasProviderKey(currentSettings, p);
    const baseUrl = p === 'custom' ? getCustomBaseUrl(currentSettings) : ((PROVIDERS[p] && PROVIDERS[p].baseUrl) || '');
    KeyModal.renderProviderKeyBar(providerKeyBarEl, p, configured, baseUrl, (target) => {
      openSettingsForProvider(target, false);
    });
  }

  async function openSettingsForProvider(providerKey, revertSelection) {
    const restoreProvider = prevProvider;
    if (revertSelection) {
      providerEl.value = restoreProvider;
      refreshKeyBar(restoreProvider);
    }
    const cleanLabel = getProviderShortLabel(providerKey);
    const url = chrome.runtime.getURL(`options.html?setupProvider=${encodeURIComponent(providerKey)}`);
    try {
      let opened = false;
      if (chrome.tabs && typeof chrome.tabs.create === 'function') {
        try {
          await chrome.tabs.create({ url, active: true });
          opened = true;
        } catch (err) {
          opened = false;
        }
      }
      if (!opened) {
        const resp = await chrome.runtime.sendMessage({ type: 'OPEN_KEY_SETUP', provider: providerKey });
        if (resp && resp.ok === false) {
          throw new Error(resp.error || 'OPEN_KEY_SETUP failed');
        }
      }
      setStatus(`已打开设置页，请填写 ${cleanLabel} API Key`, false);
    } catch (e) {
      setStatus(`无法打开设置页，请点击「完整设置」配置 ${cleanLabel}`, true);
    }
  }

  providerEl.addEventListener('change', async () => {
    const nextProvider = providerEl.value;
    if (isPaidProvider(nextProvider)) {
      const hasKey = hasProviderKey(currentSettings, nextProvider);
      const needsBaseUrl = nextProvider === 'custom' && !normalizeEndpointOrigin(getCustomBaseUrl(currentSettings));
      if (!hasKey || needsBaseUrl) {
        await openSettingsForProvider(nextProvider, true);
        return;
      }
      const preset = PROVIDERS[nextProvider] || {};
      const switchPatch = nextProvider === 'custom'
        ? { provider: 'custom' }
        : { provider: nextProvider, baseUrl: preset.baseUrl, model: preset.model };
      currentSettings = await saveSettings(switchPatch);
      prevProvider = currentSettings.provider;
      refreshKeyBar(currentSettings.provider);
      await openSettingsForProvider(nextProvider, false);
      return;
    }
    prevProvider = nextProvider;
    refreshKeyBar(nextProvider);
  });

  toggleEl.addEventListener('change', async () => {
    const enabled = toggleEl.checked;
    const patch = { enabled };
    if (enabled && (!modeEl.value || modeEl.value === 'off')) {
      modeEl.value = 'legacy';
      patch.mode = 'legacy';
    } else if (!enabled) {
      patch.mode = 'off';
    }
    currentSettings = await saveSettings(patch);
    setStatus(enabled ? '已开启' : '已关闭', false);
  });

  if (xArticleAutoEl) {
    xArticleAutoEl.addEventListener('change', async () => {
      const enabled = xArticleAutoEl.checked;
      currentSettings = await saveSettings({ xArticleAutoTranslate: enabled });
      setStatus(enabled ? 'X 长文自动翻译已开启' : 'X 长文自动翻译已关闭', false);
    });
  }

  document.getElementById('save').addEventListener('click', async () => {
    const selectedProvider = providerEl.value;
    if (isPaidProvider(selectedProvider)) {
      const hasKey = hasProviderKey(currentSettings, selectedProvider);
      const needsBaseUrl = selectedProvider === 'custom' && !normalizeEndpointOrigin(getCustomBaseUrl(currentSettings));
      if (!hasKey || needsBaseUrl) {
        setStatus(`请先配置 ${getProviderShortLabel(selectedProvider)} 的 API Key`, true);
        await openSettingsForProvider(selectedProvider, true);
        return;
      }
    }
    const patch = {
      provider: selectedProvider,
      targetLang: targetLangEl.value,
      mode: modeEl.value
    };
    if (xArticleAutoEl) patch.xArticleAutoTranslate = xArticleAutoEl.checked;
    if (patch.mode === 'off') patch.enabled = false;
    const p = PROVIDERS[patch.provider] || {};
    if (patch.provider !== 'custom') {
      patch.baseUrl = p.baseUrl;
      patch.model = p.model;
    }
    const hadPendingDisplaySave = Boolean(displaySaveTimer);
    if (displaySaveTimer) {
      clearTimeout(displaySaveTimer);
      displaySaveTimer = 0;
    }
    if (activeTab === 'display' || hadPendingDisplaySave) {
      Object.assign(patch, collectDisplayPatch());
    }
    currentSettings = await saveSettings(patch);
    prevProvider = currentSettings.provider;
    refreshKeyBar(currentSettings.provider);
    applyDisplayToControls(currentSettings);
    setStatus('已保存', false);
    if (typeof window.close === 'function') window.close();
  });

  document.getElementById('openOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
})();
