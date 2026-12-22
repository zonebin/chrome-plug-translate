// popup.js — 快速开关与快捷设置（通过 storage.onChanged 同步，不向站点标签页发送密钥）。

(async function () {
  const toggleEl = document.getElementById('toggle');
  const xArticleAutoEl = document.getElementById('xArticleAuto');
  const statusEl = document.getElementById('status');
  const providerEl = document.getElementById('provider');
  const apiKeyEl = document.getElementById('apiKey');
  const targetLangEl = document.getElementById('targetLang');
  const modeEl = document.getElementById('mode');

  // 填语言下拉
  LANGUAGES.forEach((l) => {
    const o = document.createElement('option');
    o.value = l; o.textContent = l;
    targetLangEl.appendChild(o);
  });

  const settings = await getSettings();
  toggleEl.checked = settings.enabled;
  if (xArticleAutoEl) xArticleAutoEl.checked = Boolean(settings.xArticleAutoTranslate);
  providerEl.value = settings.provider;
  apiKeyEl.value = settings.apiKey || '';
  targetLangEl.value = settings.targetLang;
  modeEl.value = settings.mode || 'legacy';
  setStatus(settings.enabled ? '已开启' : '已关闭', false);

  function setStatus(msg, isErr) {
    statusEl.textContent = msg || '';
    statusEl.style.color = isErr ? '#ffb3b3' : '#8fd89f';
  }

  toggleEl.addEventListener('change', async () => {
    const enabled = toggleEl.checked;
    const patch = { enabled };
    if (enabled && (!modeEl.value || modeEl.value === 'off')) {
      modeEl.value = 'legacy';
      patch.mode = 'legacy';
    } else if (!enabled) {
      patch.mode = 'off';
    }
    await saveSettings(patch);
    setStatus(enabled ? '已开启' : '已关闭', false);
  });

  if (xArticleAutoEl) {
    xArticleAutoEl.addEventListener('change', async () => {
      const enabled = xArticleAutoEl.checked;
      await saveSettings({ xArticleAutoTranslate: enabled });
      setStatus(enabled ? 'X 长文自动翻译已开启' : 'X 长文自动翻译已关闭', false);
    });
  }

  document.getElementById('save').addEventListener('click', async () => {
    const patch = {
      provider: providerEl.value,
      apiKey: apiKeyEl.value.trim(),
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
    await saveSettings(patch);
    setStatus('已保存', false);
  });

  document.getElementById('openOptions').addEventListener('click', () => {
    chrome.runtime.openOptionsPage();
  });
})();
