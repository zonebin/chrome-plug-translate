// key-modal.js — 仅限可信扩展页（popup / options）使用的收费引擎 API Key 配置弹窗。

(function () {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function makeSvgIcon(size, paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    paths.forEach((def) => {
      const el = document.createElementNS(SVG_NS, def.tag || 'path');
      Object.keys(def).forEach((k) => {
        if (k !== 'tag') el.setAttribute(k, def[k]);
      });
      svg.appendChild(el);
    });
    return svg;
  }

  function eyeIcon(visible) {
    if (visible) {
      return makeSvgIcon(16, [
        { d: 'M17.94 17.94A10.94 10.94 0 0 1 12 20c-7 0-11-8-11-8a21.77 21.77 0 0 1 5.06-5.94' },
        { d: 'M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a21.8 21.8 0 0 1-2.16 3.19' },
        { d: 'M1 1l22 22' },
        { d: 'M14.12 14.12a3 3 0 1 1-4.24-4.24' }
      ]);
    }
    return makeSvgIcon(16, [
      { d: 'M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z' },
      { tag: 'circle', cx: '12', cy: '12', r: '3' }
    ]);
  }

  function shieldIcon() {
    return makeSvgIcon(14, [
      { d: 'M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z' },
      { d: 'm9 12 2 2 4-4' }
    ]);
  }

  function closeIcon() {
    return makeSvgIcon(16, [
      { d: 'M18 6 6 18' },
      { d: 'm6 6 12 12' }
    ]);
  }

  function externalIcon() {
    return makeSvgIcon(12, [
      { d: 'M15 3h6v6' },
      { d: 'M10 14 21 3' },
      { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }
    ]);
  }

  async function ensureCustomOriginPermission(baseUrl) {
    const origin = normalizeEndpointOrigin(baseUrl);
    if (!origin) {
      return { ok: false, error: '自定义 API 地址无效（仅允许 HTTPS 或 localhost/127.0.0.1 HTTP）' };
    }
    if (!chrome.permissions || typeof chrome.permissions.request !== 'function') {
      return { ok: true, origin };
    }
    const granted = await chrome.permissions.request({ origins: [origin + '/*'] });
    if (!granted) {
      return { ok: false, error: '已拒绝自定义主机权限: ' + origin };
    }
    return { ok: true, origin };
  }

  function getFocusableElements(container) {
    return Array.from(container.querySelectorAll(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )).filter((el) => el.offsetParent !== null);
  }

  let activeClose = null;

  function openProviderKeyModal(options) {
    if (activeClose) activeClose(null);

    const opts = options && typeof options === 'object' ? options : {};
    const provider = isPaidProvider(opts.provider) ? opts.provider : 'deepseek';
    const preset = PROVIDERS[provider] || {};
    const displayName = getProviderShortLabel(provider);
    const isCustom = provider === 'custom';
    const compact = Boolean(opts.compact);
    const existingKey = typeof opts.apiKey === 'string' ? opts.apiKey.trim() : '';
    const initialBaseUrl = isCustom
      ? (isPresetBaseUrl(opts.baseUrl) ? '' : String(opts.baseUrl || '').trim())
      : (preset.baseUrl || '');
    const initialModel = isCustom
      ? String(opts.model || '').trim()
      : (String(opts.model || '').trim() || preset.model || '');
    const previouslyFocused = document.activeElement;

    return new Promise((resolve) => {
      let settled = false;
      let keyVisible = false;
      let busy = false;

      const backdrop = document.createElement('div');
      backdrop.className = 'km-backdrop' + (compact ? ' is-compact' : '');
      backdrop.setAttribute('role', 'presentation');

      const dialog = document.createElement('div');
      dialog.className = 'km-dialog' + (compact ? ' is-compact' : '');
      dialog.setAttribute('role', 'dialog');
      dialog.setAttribute('aria-modal', 'true');
      dialog.setAttribute('aria-labelledby', 'km-dialog-title');
      dialog.setAttribute('aria-describedby', 'km-dialog-desc');

      // Header
      const header = document.createElement('div');
      header.className = 'km-header';

      const titleGroup = document.createElement('div');
      titleGroup.className = 'km-title-group';

      const titleRow = document.createElement('div');
      titleRow.className = 'km-title-row';

      const dot = document.createElement('span');
      dot.className = 'km-dot';
      dot.setAttribute('aria-hidden', 'true');

      const title = document.createElement('h3');
      title.id = 'km-dialog-title';
      title.className = 'km-title';
      title.textContent = existingKey ? `管理 ${displayName} 密钥` : `配置 ${displayName} 密钥`;

      const badge = document.createElement('span');
      badge.className = 'km-badge' + (existingKey ? ' is-ok' : '');
      badge.textContent = existingKey ? '已配置' : (preset.billingTag || '需 Key');

      titleRow.append(dot, title, badge);

      const subtitle = document.createElement('p');
      subtitle.id = 'km-dialog-desc';
      subtitle.className = 'km-subtitle';
      subtitle.textContent = preset.keyHint || '此翻译接口为付费或需鉴权服务，请填写 API Key 后启用。';

      titleGroup.append(titleRow, subtitle);

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'km-close';
      closeBtn.setAttribute('aria-label', '关闭弹窗');
      closeBtn.appendChild(closeIcon());

      header.append(titleGroup, closeBtn);

      // Body
      const body = document.createElement('div');
      body.className = 'km-body';

      let baseUrlInput = null;
      let modelInput = null;

      if (!isCustom) {
        const metaCard = document.createElement('div');
        metaCard.className = 'km-meta-card';

        const urlRow = document.createElement('div');
        urlRow.className = 'km-meta-row';
        const urlK = document.createElement('span');
        urlK.className = 'km-meta-key';
        urlK.textContent = '接口地址';
        const urlV = document.createElement('span');
        urlV.className = 'km-meta-val';
        urlV.textContent = preset.baseUrl;
        urlV.title = preset.baseUrl;
        urlRow.append(urlK, urlV);

        const modelRow = document.createElement('div');
        modelRow.className = 'km-meta-row';
        const modelK = document.createElement('span');
        modelK.className = 'km-meta-key';
        modelK.textContent = '默认模型';
        const modelV = document.createElement('span');
        modelV.className = 'km-meta-val';
        modelV.textContent = initialModel;
        modelRow.append(modelK, modelV);

        metaCard.append(urlRow, modelRow);

        if (preset.keyUrl && /^https:\/\//.test(preset.keyUrl)) {
          const linkRow = document.createElement('div');
          linkRow.className = 'km-link-row';
          const link = document.createElement('a');
          link.className = 'km-link';
          link.href = preset.keyUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = `获取 ${displayName} API Key`;
          link.appendChild(externalIcon());
          linkRow.appendChild(link);
          metaCard.appendChild(linkRow);
        }

        body.appendChild(metaCard);
      } else {
        const urlField = document.createElement('div');
        urlField.className = 'km-field';
        const urlLabel = document.createElement('label');
        urlLabel.className = 'km-label';
        urlLabel.setAttribute('for', 'km-base-url');
        urlLabel.textContent = 'API Base URL';
        baseUrlInput = document.createElement('input');
        baseUrlInput.id = 'km-base-url';
        baseUrlInput.type = 'text';
        baseUrlInput.className = 'km-input';
        baseUrlInput.placeholder = 'https://api.example.com/v1';
        baseUrlInput.autocomplete = 'off';
        baseUrlInput.spellcheck = false;
        baseUrlInput.value = initialBaseUrl;
        urlField.append(urlLabel, baseUrlInput);

        const modelField = document.createElement('div');
        modelField.className = 'km-field';
        const modelLabel = document.createElement('label');
        modelLabel.className = 'km-label';
        modelLabel.setAttribute('for', 'km-model');
        modelLabel.textContent = '模型名称';
        modelInput = document.createElement('input');
        modelInput.id = 'km-model';
        modelInput.type = 'text';
        modelInput.className = 'km-input';
        modelInput.placeholder = 'gpt-4o-mini / qwen-plus';
        modelInput.autocomplete = 'off';
        modelInput.spellcheck = false;
        modelInput.value = initialModel;
        modelField.append(modelLabel, modelInput);

        body.append(urlField, modelField);
      }

      // API Key input
      const keyField = document.createElement('div');
      keyField.className = 'km-field';
      const keyLabelRow = document.createElement('div');
      keyLabelRow.className = 'km-label-row';
      const keyLabel = document.createElement('label');
      keyLabel.className = 'km-label';
      keyLabel.setAttribute('for', 'km-api-key');
      keyLabel.textContent = 'API Key';
      keyLabelRow.appendChild(keyLabel);

      let clearBtn = null;
      if (existingKey && typeof opts.onClear === 'function') {
        clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'km-clear-btn';
        clearBtn.textContent = '清除已保存密钥';
        keyLabelRow.appendChild(clearBtn);
      }

      const inputWrap = document.createElement('div');
      inputWrap.className = 'km-input-wrap';
      const keyInput = document.createElement('input');
      keyInput.id = 'km-api-key';
      keyInput.type = 'password';
      keyInput.className = 'km-input has-toggle';
      keyInput.placeholder = preset.keyPlaceholder || 'sk-...';
      keyInput.autocomplete = 'off';
      keyInput.spellcheck = false;
      keyInput.value = existingKey;

      const eyeBtn = document.createElement('button');
      eyeBtn.type = 'button';
      eyeBtn.className = 'km-eye-btn';
      eyeBtn.setAttribute('aria-label', '显示 API Key');
      eyeBtn.setAttribute('aria-pressed', 'false');
      eyeBtn.appendChild(eyeIcon(false));

      inputWrap.append(keyInput, eyeBtn);
      keyField.append(keyLabelRow, inputWrap);

      const privacy = document.createElement('div');
      privacy.className = 'km-privacy';
      const privacyText = document.createElement('span');
      privacyText.textContent = '仅保存于本机，绝不注入网页或上传第三方。';
      privacy.append(shieldIcon(), privacyText);

      const feedback = document.createElement('div');
      feedback.className = 'km-feedback';
      feedback.setAttribute('role', 'status');
      feedback.setAttribute('aria-live', 'polite');

      body.append(keyField, privacy, feedback);

      // Footer
      const footer = document.createElement('div');
      footer.className = 'km-footer';

      const testBtn = document.createElement('button');
      testBtn.type = 'button';
      testBtn.className = 'km-btn km-btn-test';
      testBtn.textContent = '测试连接';

      const footerRight = document.createElement('div');
      footerRight.className = 'km-footer-right';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'km-btn km-btn-ghost';
      cancelBtn.textContent = '取消';

      const saveBtn = document.createElement('button');
      saveBtn.type = 'button';
      saveBtn.className = 'km-btn km-btn-primary';
      saveBtn.textContent = opts.saveLabel || (existingKey ? '保存更新' : '保存并切换');

      footerRight.append(cancelBtn, saveBtn);
      footer.append(testBtn, footerRight);

      dialog.append(header, body, footer);
      backdrop.appendChild(dialog);
      document.body.appendChild(backdrop);

      const prevBodyMinHeight = compact ? document.body.style.minHeight : '';
      if (compact) {
        document.body.style.minHeight = isCustom ? '420px' : '370px';
      }

      function setFeedback(text, kind) {
        feedback.textContent = text || '';
        feedback.className = 'km-feedback' + (kind ? ` is-${kind}` : '');
      }

      function setBusy(state) {
        busy = state;
        saveBtn.disabled = state;
        testBtn.disabled = state;
        cancelBtn.disabled = state;
        if (clearBtn) clearBtn.disabled = state;
      }

      function collectDraft() {
        const apiKey = keyInput.value.trim();
        const baseUrl = isCustom ? baseUrlInput.value.trim().replace(/\/+$/, '') : preset.baseUrl;
        const model = isCustom ? modelInput.value.trim() : initialModel;
        return { provider, apiKey, baseUrl, model };
      }

      function validateDraft(draft) {
        keyInput.classList.remove('is-invalid');
        if (baseUrlInput) baseUrlInput.classList.remove('is-invalid');
        if (modelInput) modelInput.classList.remove('is-invalid');

        if (isCustom) {
          if (!draft.baseUrl || !normalizeEndpointOrigin(draft.baseUrl)) {
            baseUrlInput.classList.add('is-invalid');
            baseUrlInput.focus();
            return '请输入有效的 API Base URL（仅允许 HTTPS 或 localhost / 127.0.0.1 HTTP）';
          }
          if (!draft.model) {
            modelInput.classList.add('is-invalid');
            modelInput.focus();
            return '请填写自定义接口的模型名称';
          }
        }
        if (!draft.apiKey) {
          keyInput.classList.add('is-invalid');
          keyInput.focus();
          return `请填写 ${displayName} 的 API Key`;
        }
        return '';
      }

      function finish(result) {
        if (settled) return;
        settled = true;
        activeClose = null;
        document.removeEventListener('keydown', onKeyDown, true);
        backdrop.classList.remove('is-open');
        if (compact) {
          document.body.style.minHeight = prevBodyMinHeight;
        }
        setTimeout(() => {
          if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
        }, 180);
        if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
          try { previouslyFocused.focus(); } catch (e) { /* ignore */ }
        }
        resolve(result);
      }

      activeClose = finish;

      function onKeyDown(e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          if (!busy) finish(null);
          return;
        }
        if (e.key === 'Tab') {
          const focusable = getFocusableElements(dialog);
          if (!focusable.length) return;
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (e.shiftKey && document.activeElement === first) {
            e.preventDefault();
            last.focus();
          } else if (!e.shiftKey && document.activeElement === last) {
            e.preventDefault();
            first.focus();
          }
          return;
        }
        if (e.key === 'Enter' && e.target && e.target.tagName === 'INPUT' && !busy) {
          e.preventDefault();
          handleSave();
        }
      }

      async function handleSave() {
        if (busy) return;
        const draft = collectDraft();
        const err = validateDraft(draft);
        if (err) {
          setFeedback(err, 'error');
          return;
        }
        setBusy(true);
        try {
          if (isCustom) {
            const perm = await ensureCustomOriginPermission(draft.baseUrl);
            if (!perm.ok) {
              setFeedback(perm.error, 'error');
              setBusy(false);
              return;
            }
          }
          if (typeof opts.onSave === 'function') {
            await opts.onSave(draft);
          }
          finish({ action: 'save', draft });
        } catch (e) {
          setFeedback('保存失败：' + (e && e.message ? e.message : String(e)), 'error');
          setBusy(false);
        }
      }

      async function handleTest() {
        if (busy) return;
        const draft = collectDraft();
        const err = validateDraft(draft);
        if (err) {
          setFeedback(err, 'error');
          return;
        }
        setBusy(true);
        setFeedback('正在测试连接…', 'info');
        try {
          if (isCustom) {
            const perm = await ensureCustomOriginPermission(draft.baseUrl);
            if (!perm.ok) {
              setFeedback(perm.error, 'error');
              setBusy(false);
              return;
            }
          }
          const resp = await chrome.runtime.sendMessage({
            type: 'TEST_TRANSLATE',
            text: 'Hello, world!',
            draft: {
              provider: draft.provider,
              apiKey: draft.apiKey,
              baseUrl: draft.baseUrl,
              model: draft.model
            }
          });
          if (resp && resp.ok) {
            setFeedback(`连接成功 · 示例译文：${resp.translated}`, 'success');
          } else {
            setFeedback('连接失败：' + ((resp && resp.error) || '未知错误'), 'error');
          }
        } catch (e) {
          setFeedback('连接失败：' + (e && e.message ? e.message : String(e)), 'error');
        } finally {
          setBusy(false);
        }
      }

      eyeBtn.addEventListener('click', () => {
        keyVisible = !keyVisible;
        keyInput.type = keyVisible ? 'text' : 'password';
        eyeBtn.setAttribute('aria-pressed', keyVisible ? 'true' : 'false');
        eyeBtn.setAttribute('aria-label', keyVisible ? '隐藏 API Key' : '显示 API Key');
        eyeBtn.textContent = '';
        eyeBtn.appendChild(eyeIcon(keyVisible));
      });

      keyInput.addEventListener('input', () => keyInput.classList.remove('is-invalid'));
      if (baseUrlInput) baseUrlInput.addEventListener('input', () => baseUrlInput.classList.remove('is-invalid'));
      if (modelInput) modelInput.addEventListener('input', () => modelInput.classList.remove('is-invalid'));

      closeBtn.addEventListener('click', () => { if (!busy) finish(null); });
      cancelBtn.addEventListener('click', () => { if (!busy) finish(null); });
      saveBtn.addEventListener('click', handleSave);
      testBtn.addEventListener('click', handleTest);

      if (clearBtn) {
        clearBtn.addEventListener('click', async () => {
          if (busy) return;
          setBusy(true);
          try {
            await opts.onClear(provider);
            finish({ action: 'clear', provider });
          } catch (e) {
            setFeedback('清除失败：' + (e && e.message ? e.message : String(e)), 'error');
            setBusy(false);
          }
        });
      }

      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop && !busy) finish(null);
      });

      document.addEventListener('keydown', onKeyDown, true);

      requestAnimationFrame(() => {
        backdrop.classList.add('is-open');
        if (isCustom && !baseUrlInput.value.trim()) {
          baseUrlInput.focus();
        } else {
          keyInput.focus();
          if (keyInput.value) keyInput.select();
        }
      });
    });
  }

  function renderProviderKeyBar(container, provider, configured, baseUrl, onConfigure) {
    if (!container) return;
    container.textContent = '';
    const paid = isPaidProvider(provider);
    const isCustom = provider === 'custom';
    const needsBaseUrl = isCustom && !normalizeEndpointOrigin(baseUrl);
    const ready = !paid || (configured && !needsBaseUrl);
    const displayName = getProviderShortLabel(provider);

    container.className = 'provider-key-bar' + (paid ? (ready ? ' is-ready' : ' is-missing') : '');

    const status = document.createElement('div');
    status.className = 'provider-key-status';

    const dot = document.createElement('span');
    dot.className = 'provider-key-dot';
    dot.setAttribute('aria-hidden', 'true');

    const text = document.createElement('span');
    text.className = 'provider-key-text';
    if (!paid) {
      text.textContent = '免费接口 · 无需 API Key';
    } else if (!configured) {
      text.textContent = `${displayName} · 未配置 API Key`;
    } else if (needsBaseUrl) {
      text.textContent = `${displayName} · 缺少有效 Base URL`;
    } else {
      text.textContent = `${displayName} · 已配置 Key`;
    }

    status.append(dot, text);
    container.appendChild(status);

    if (paid && typeof onConfigure === 'function') {
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'provider-key-action';
      action.textContent = ready ? '管理 Key' : '填写 Key';
      action.addEventListener('click', () => onConfigure(provider));
      container.appendChild(action);
    }
  }

  window.KeyModal = {
    openProviderKeyModal,
    renderProviderKeyBar
  };
})();
