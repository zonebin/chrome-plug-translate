// content.js — YouTube 双语字幕引擎（MV3 isolated world）。
// 字幕获取采用三层策略（参考 youtube-transcript-minimal 的验证方案）：
//   Path 1: timedtext 原样 baseUrl（XML）/ fmt=json3
//   Path 2: innertube get_transcript API（带 visitor/identity 头）
//   Path 3: 驱动 YouTube「显示转录稿」面板，抓取渲染结果
// 之后：碎片 cue 合并成整句 → AI 翻译（走 background）→ 双语 overlay。

(function () {
  'use strict';
  if (window.__dshYtSubLoaded) return;
  window.__dshYtSubLoaded = true;

  let settings = null;
  let enabled = false;
  let currentVideoId = null;
  let lastHtml = null; // 最近一次 refetch 的 watch 页 HTML（供 transcript API 复用）

  let cues = [];        // {start, end, text, words?: [{text,start,end}]}
  let sentences = [];   // {start, end, text, key, words: [{text,start,end}]}
  let transCache = new Map();
  let translating = new Set();
  const MAX_TIMEDTEXT_CHARS = 32 * 1024 * 1024;

  let rafId = null;
  let lastActiveKey = null;
  let bridgeInjected = false;
  let failedKeys = new Set();
  let retryMeta = new Map(); // key -> { attempts, nextAt }
  let cooldownUntil = 0;
  let translationGen = 0;
  const MAX_INFLIGHT_TRANSLATIONS = 4;
  const MAX_SENTENCE_RETRIES = 3;
  const MAX_INFLIGHT_BATCHES = 2;
  const URGENT_BATCH_SIZE = 4;
  const BATCH_MAX_CHARS = 2000;
  const BATCH_CONTEXT_WINDOW = 3;
  let inflightBatches = 0;
  let acquiring = false;
  let lastTranslateError = '';

  let overlayEl = null, listEl = null, headTitleEl = null;
  let itemEls = [];      // 每条句子的 DOM 元素
  let diagEl = null, diagHideTimer = null;
  let mode = 'legacy';   // 'legacy'（经典模式）| 'learning'（学习模式）| 'off'
  let bottomEl = null, bottomOrigEl = null, bottomTransEl = null;
  let stageEl = null, legacyViewEl = null, learningViewEl = null;
  let legacySubAreaEl = null, learnSubAreaEl = null;
  let legacySlotEl = null, learnSlotEl = null, learnVidStage = null, captionHostEl = null, slotResizeObs = null;
  let legacyCtlEl = null, legacyTimeEl = null, legacyIdxEl = null;
  let legacyPlayEl = null, legacyMuteEl = null, legacySpeedBtnEl = null;
  let learnCtlEl = null, learnSidebarEl = null, learnListEl = null, learnTabCountEl = null;
  let learnAuraEl = null, learnNavTitleEl = null, learnNavChannelEl = null, learnEngineEl = null;
  let learnNavRightEl = null, learnEngineProviderEl = null, learnEngineLangEl = null, engineMenuEl = null;
  let modeMenuProviderDescEl = null, lastOverlayControlsBottom = '';
  let modeMenuDisplayDescEl = null, displayMenuEl = null, displayMenuControls = null;
  let displayMenuSaveTimer = 0, lastLocalDisplayMenuEditAt = 0, applyingLocalDisplayMenu = false;
  let lastModeMenuAnchor = null;
  let keyPromptEl = null, keyPromptTitleEl = null, keyPromptBadgeEl = null, keyPromptDescEl = null, keyPromptProvider = '', keyPromptPrevFocus = null;
  let learnTimeEl = null;
  let learnPlayEl = null, learnMuteEl = null;
  let learnSpeedBtnEl = null, learnIdxEl = null;
  let speedPanelEl = null, speedSliderEl = null, speedValueEl = null;
  let lastSyncedMp = null;
  let lastSlotRectKey = '';
  let pendingStageSync = false;
  let overlayOffsetObs = null;
  let overlayOffsetTarget = null;
  let overlayOffsetChrome = null;
  let overlayOffsetRaf = 0;
  let nativeLayoutSyncTimer = 0;
  let nativeLayoutSyncRaf = 0;
  let nativeLayoutSyncPending = false;
  let stageEntrySidebarWidth = null;
  let stageEntryViewportWidth = 0;
  let learnRate = 1;
  let repeatOn = false;
  let repeatIdx = -1;
  let autoPause = false;
  let autoPausedKey = null;
  let lastPlayTime = -1;
  let lastPlayIdx = -1;
  let lastRenderKey = null;
  let wordEls = [];            // 学习模式逐词 token
  let wordTimes = [];          // 学习模式逐词起止时间
  let lastWordIdx = -1;
  let lastWordRate = 1;
  let lastWordPaused = false;
  let lastWordSyncTime = -1;
  let lastWordSyncPerf = 0;

  function videoEl() {
    return (
      document.querySelector('#movie_player video.html5-main-video') ||
      document.querySelector('#movie_player video') ||
      document.querySelector('video.html5-main-video') ||
      document.querySelector('video')
    );
  }
  const SVG_NS = 'http://www.w3.org/2000/svg';

  function makeSvg(viewBox, size, paths) {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('fill', 'currentColor');
    for (const def of paths) {
      const p = document.createElementNS(SVG_NS, 'path');
      if (typeof def === 'string') {
        p.setAttribute('d', def);
      } else {
        for (const k in def) p.setAttribute(k, def[k]);
      }
      svg.appendChild(p);
    }
    return svg;
  }

  const ICONS = {
    brand: 'M2.26981 3.3543C2.49747 3.08644 2.80895 2.99474 3.0825 3.00023C4.04646 3.0195 6.89828 3.35796 10.113 4.63373C11.8224 4.03793 14.0853 3.55535 16.8303 3.526C17.4822 3.51903 18 4.05545 18 4.70159V10.8281C18 11.4858 17.4752 12.0003 16.8485 12.0121C15.9601 12.0288 14.9544 12.1145 14.1241 12.2113V14.9603C14.1241 15.0724 14.1102 15.1987 14.0706 15.3292C13.7792 16.2894 13.0493 16.9508 12.2382 17.3637C11.4256 17.7775 10.4644 17.9804 9.55306 17.9986C8.64761 18.0168 7.71703 17.8538 6.98212 17.4604C6.23348 17.0596 5.60439 16.3595 5.60439 15.3428V15.339L5.63937 11.7304C5.44415 11.6614 5.19389 11.5813 4.91526 11.4999C4.2171 11.2958 3.42754 11.1084 2.95856 11.0582C2.47548 11.0065 2.01845 10.6037 2.01088 10.0191C1.98858 8.29598 2.00645 5.08082 2.01277 4.09242C2.0141 3.88666 2.06169 3.59918 2.26981 3.3543ZM7.17098 11.2332L7.15542 12.8654C8.43327 11.8278 10.4426 11.1551 13.2565 10.7627C14.1141 10.6431 15.3426 10.5148 16.473 10.4747V5.0801C13.9265 5.14874 11.8658 5.63148 10.3578 6.18703C8.81528 6.75533 7.80923 7.48847 7.32084 8.00885C7.21419 8.12248 7.13535 8.33217 7.1396 8.67776L7.17098 11.2332ZM7.20812 15.2532C7.15751 15.3745 7.13846 15.5122 7.19502 15.6309C7.27198 15.7925 7.42598 15.9482 7.69541 16.0924C8.13611 16.3283 8.79056 16.4665 9.52289 16.4518C10.2493 16.4372 10.9787 16.2735 11.5525 15.9813C12.0295 15.7385 12.3534 15.4331 12.5245 15.0909C12.5803 14.9795 12.5972 14.854 12.5972 14.7294V12.4303C9.11285 13.0326 7.70422 14.0632 7.20812 15.2532ZM5.62999 10.101L5.61276 8.697C5.60612 8.15644 5.71821 7.4713 6.21428 6.94271C6.63293 6.49665 7.25541 6.0036 8.07195 5.54282C6.11249 4.91405 4.44095 4.65652 3.53687 4.57637C3.53018 5.76394 3.52035 8.05492 3.53329 9.5791C4.09274 9.6758 4.7712 9.84755 5.33843 10.0133C5.43781 10.0424 5.5354 10.0717 5.62999 10.101Z',
    play: 'M8 5.14v14l11-7-11-7z',
    pause: 'M6 5h4v14H6V5zm8 0h4v14h-4V5z',
    prev: 'M6 6h2v12H6zm3.5 6l8.5 6V6z',
    next: 'M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z',
    rewind2: [
      'M8.49,21.29q-1.64-0.71-2.85-1.93T3.71,16.51T3,13q0-0.43 0.29-0.71T4,12t0.71,0.29T5,13q0,2.92 2.04,4.96T12,20t4.96-2.04Q19,15.93 19,13q0-2.93-2.04-4.96T12,6H11.85L12.7,6.85q0.3,0.3 0.29,0.7T12.7,8.25q-0.3,0.3-0.71,0.31q-0.41,0.01-0.71-0.29L8.7,5.7Q8.4,5.4 8.4,5T8.7,4.3l2.57-2.57q0.3-0.3 0.71-0.29T12.7,1.75q0.28,0.3 0.29,0.7T12.7,3.15L11.85,4H12q1.88,0 3.51,0.71q1.64,0.71 2.85,1.93t1.93,2.85T21,13t-0.71,3.51t-1.93,2.85t-2.85,1.93T12,22T8.49,21.29Z',
      { d: 'M10.25 11.6q0.2-1.35 1.75-1.35t1.75 1.3q0 0.75-0.9 1.55l-2.6 2.15h3.6', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }
    ],
    close: 'M18.3 5.71a1 1 0 0 0-1.41 0L12 10.59 7.11 5.7A1 1 0 0 0 5.7 7.11L10.59 12 5.7 16.89a1 1 0 1 0 1.41 1.41L12 13.41l4.89 4.89a1 1 0 0 0 1.41-1.41L13.41 12l4.89-4.89a1 1 0 0 0 0-1.4z',
    back: 'M15.41 7.41L14 6l-6 6 6 6 1.41-1.41L10.83 12z',
    fullscreen: 'M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z',
    sidebar: 'M3 4a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V4zm12 0v16h4V4h-4zm-2 0H5v16h8V4z',
    volumeOn: 'M3 9v6h4l5 5V4L7 9H3zm13.5 3c0-1.77-1.02-3.29-2.5-4.03v8.05c1.48-.73 2.5-2.25 2.5-4.02z',
    volumeOff: 'M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0 0 21 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 0 0 3.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z',
    modeSwitch: 'M4 5h16a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zm0 2v10h10V7H4zm12 0v10h4V7h-4z',
    learnIcon: 'M12 3L1 9l4 2.18v6L12 21l7-3.82v-6l2-1.09V17h2V9L12 3zm6.82 6L12 12.72 5.18 9 12 5.28 18.82 9zM17 15.99l-5 2.73-5-2.73v-3.72L12 15l5-2.73v3.72z',
    chevronDown: 'M7.41 8.59L12 13.17l4.59-4.58L18 10l-6 6-6-6 1.41-1.41z',
    displaySliders: 'M3 17v2h6v-2H3zM3 5v2h10V5H3zm10 16v-2h8v-2h-8v-2h-2v6h2zM7 9v2H3v2h4v2h2V9H7zm14 4v-2H11v2h10zm-6-4h2V7h4V5h-4V3h-2v6z',
    translateEngine: 'M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm6.93 9h-3.17a15.3 15.3 0 0 0-1.38-5.01A8.03 8.03 0 0 1 18.93 11zM12 4.04c.83 1.2 1.48 2.53 1.91 3.96h-3.82c.43-1.43 1.08-2.76 1.91-3.96zM4.26 14C4.1 13.36 4 12.69 4 12s.1-1.36.26-2h3.38c-.08.66-.14 1.32-.14 2 0 .68.06 1.34.14 2H4.26zm.82 2h3.17a15.3 15.3 0 0 0 1.38 5.01A8.03 8.03 0 0 1 5.08 16zm3.17-8H5.08a8.03 8.03 0 0 1 4.55-5.01A15.3 15.3 0 0 0 8.25 8zM12 19.96c-.83-1.2-1.48-2.53-1.91-3.96h3.82c-.43 1.43-1.08 2.76-1.91 3.96zM14.34 14H9.66c-.09-.66-.16-1.32-.16-2 0-.68.07-1.35.16-2h4.68c.09.65.16 1.32.16 2 0 .68-.07 1.34-.16 2zm.04 7.01A15.3 15.3 0 0 0 15.76 16h3.17a8.03 8.03 0 0 1-4.55 5.01zM16.36 14c.08-.66.14-1.32.14-2 0-.68-.06-1.34-.14-2h3.38c.16.64.26 1.31.26 2s-.1 1.36-.26 2h-3.38z',
    check: 'M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z'
  };

  /* ---------------- 诊断状态条 ---------------- */
  function diag(msg, sticky) {
    if (!diagEl) {
      diagEl = document.createElement('div');
      diagEl.id = 'dsh-diag';
      diagEl.style.cssText =
        'position:fixed;bottom:92px;left:24px;z-index:2147483647;' +
        'background:rgba(18,18,22,0.9);color:rgba(255,255,255,0.88);font:12px/1.45 system-ui,sans-serif;' +
        'border:1px solid rgba(255,255,255,0.12);padding:6px 12px;border-radius:8px;' +
        'max-width:48vw;white-space:pre-wrap;pointer-events:none;box-shadow:0 6px 20px rgba(0,0,0,0.35);';
      (document.body || document.documentElement).appendChild(diagEl);
    }
    diagEl.textContent = '[双语字幕] ' + msg;
    diagEl.style.display = 'block';
    clearTimeout(diagHideTimer);
    if (!sticky) diagHideTimer = setTimeout(() => { if (diagEl) diagEl.style.display = 'none'; }, 2400);
  }
  function diagKeep() { clearTimeout(diagHideTimer); }

  /* ---------------- 播放器下方入口按钮 + 模式菜单 ---------------- */
  let translateBtnEl = null, modeMenuEl = null, mountTimer = null;
  let stageModeBtnEl = null, stageModeIconEl = null, stageModeLabelEl = null;

  function syncStageModeButton() {
    if (!stageModeBtnEl) return;
    const isLearning = mode === 'learning';
    stageModeBtnEl.classList.toggle('is-learning', isLearning);
    stageModeBtnEl.classList.toggle('is-legacy', mode === 'legacy');
    if (stageModeLabelEl) {
      stageModeLabelEl.textContent = isLearning ? '学习模式' : '经典模式';
    }
    if (stageModeIconEl) {
      const iconPath = isLearning ? ICONS.learnIcon : ICONS.modeSwitch;
      if (stageModeIconEl.dataset.iconKey !== iconPath) {
        stageModeIconEl.dataset.iconKey = iconPath;
        const nextIcon = makeSvg('0 0 24 24', 14, [iconPath]);
        const prevIcon = stageModeIconEl.querySelector('svg');
        if (prevIcon) stageModeIconEl.replaceChild(nextIcon, prevIcon);
        else stageModeIconEl.appendChild(nextIcon);
      }
    }
  }

  function hideModeMenu() {
    if (modeMenuEl) modeMenuEl.style.display = 'none';
    if (stageModeBtnEl) {
      stageModeBtnEl.classList.remove('is-open');
      stageModeBtnEl.setAttribute('aria-expanded', 'false');
    }
  }

  function hideEngineMenu() {
    if (engineMenuEl) engineMenuEl.style.display = 'none';
    if (learnEngineEl) {
      learnEngineEl.classList.remove('is-open');
      learnEngineEl.setAttribute('aria-expanded', 'false');
    }
  }

  function hideDisplayMenu() {
    if (displayMenuEl) displayMenuEl.style.display = 'none';
    if (stageModeBtnEl && (!modeMenuEl || modeMenuEl.style.display === 'none')) {
      stageModeBtnEl.classList.remove('is-open');
      stageModeBtnEl.setAttribute('aria-expanded', 'false');
    }
  }

  function refreshModeMenuDisplay() {
    if (!modeMenuDisplayDescEl) return;
    const s = settings || DEFAULTS;
    const showOrig = s.showOriginal !== false;
    const showTrans = s.showTranslation !== false;
    const fontSize = Math.round(clampDisplayNumber(s.fontSize, 14, 36, DEFAULTS.fontSize));
    const pct = Math.round(clampDisplayNumber(s.backgroundOpacity, 0, 1, DEFAULTS.backgroundOpacity) * 100);
    const labelMode = (showOrig && showTrans)
      ? '双语'
      : (showOrig ? '仅原文' : (showTrans ? '仅译文' : '已隐藏'));
    modeMenuDisplayDescEl.textContent = labelMode + ' · ' + fontSize + 'px · 不透明度 ' + pct + '%';
  }

  function refreshModeMenuProvider() {
    if (!modeMenuProviderDescEl) return;
    const s = settings || DEFAULTS;
    const pLabel = (PROVIDERS[s.provider] && PROVIDERS[s.provider].label) || s.provider || '翻译';
    const cleanProvider = pLabel.replace(/（.*）/, '');
    const targetLang = s.targetLang || '简体中文';
    modeMenuProviderDescEl.textContent = cleanProvider + ' · ' + targetLang;
  }

  function refreshEngineMenu() {
    if (engineMenuEl) {
      const s = settings || DEFAULTS;
      const curProvider = s.provider || DEFAULTS.provider;
      engineMenuEl.querySelectorAll('.dsh-menu-item').forEach((it) => {
        const pKey = it.dataset.provider;
        it.classList.toggle('on', pKey === curProvider);
        const badge = it.querySelector('.dsh-engine-item-badge');
        if (badge && pKey) {
          if (!isPaidProvider(pKey)) {
            badge.textContent = '免费';
            badge.className = 'dsh-engine-item-badge is-free';
          } else if (hasProviderKey(s, pKey) && (pKey !== 'custom' || Boolean(s.customBaseUrl) || (s.provider === 'custom' && s.baseUrl && !isPresetBaseUrl(s.baseUrl)))) {
            badge.textContent = '已配置';
            badge.className = 'dsh-engine-item-badge is-ok';
          } else {
            badge.textContent = '需 Key';
            badge.className = 'dsh-engine-item-badge is-need-key';
          }
        }
      });
    }
    refreshModeMenuProvider();
  }

  function hideKeyPromptModal() {
    if (!keyPromptEl) return;
    const wasOpen = keyPromptEl.classList.contains('is-open');
    keyPromptEl.classList.remove('is-open');
    keyPromptEl.setAttribute('aria-hidden', 'true');
    keyPromptProvider = '';
    if (wasOpen && keyPromptPrevFocus && typeof keyPromptPrevFocus.focus === 'function') {
      try { keyPromptPrevFocus.focus(); } catch (e) { /* ignore */ }
    }
    keyPromptPrevFocus = null;
  }

  function ensureKeyPromptModal() {
    if (keyPromptEl) return;
    keyPromptEl = document.createElement('div');
    keyPromptEl.className = 'dsh-key-prompt-backdrop';
    keyPromptEl.setAttribute('role', 'presentation');
    keyPromptEl.setAttribute('aria-hidden', 'true');
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick'].forEach((evName) => {
      keyPromptEl.addEventListener(evName, (e) => e.stopPropagation());
    });
    keyPromptEl.addEventListener('click', (e) => {
      if (e.target === keyPromptEl) {
        e.stopPropagation();
        hideKeyPromptModal();
      }
    });

    const dialog = document.createElement('div');
    dialog.className = 'dsh-key-prompt-dialog';
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-labelledby', 'dsh-key-prompt-title');

    const head = document.createElement('div');
    head.className = 'dsh-key-prompt-head';
    const titleWrap = document.createElement('div');
    titleWrap.className = 'dsh-key-prompt-title-wrap';
    const dot = document.createElement('span');
    dot.className = 'dsh-key-prompt-dot';
    dot.setAttribute('aria-hidden', 'true');
    keyPromptTitleEl = document.createElement('h3');
    keyPromptTitleEl.id = 'dsh-key-prompt-title';
    keyPromptTitleEl.className = 'dsh-key-prompt-title';
    keyPromptBadgeEl = document.createElement('span');
    keyPromptBadgeEl.className = 'dsh-key-prompt-badge';
    titleWrap.append(dot, keyPromptTitleEl, keyPromptBadgeEl);
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'dsh-key-prompt-close';
    closeBtn.setAttribute('aria-label', '关闭提示');
    closeBtn.appendChild(makeSvg('0 0 24 24', 16, [ICONS.close]));
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideKeyPromptModal();
    });
    head.append(titleWrap, closeBtn);

    keyPromptDescEl = document.createElement('p');
    keyPromptDescEl.className = 'dsh-key-prompt-desc';

    const note = document.createElement('div');
    note.className = 'dsh-key-prompt-note';
    note.textContent = '保存后当前页面自动同步生效，密钥绝不暴露给网页。';

    const actions = document.createElement('div');
    actions.className = 'dsh-key-prompt-actions';
    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'dsh-key-prompt-btn is-ghost';
    cancelBtn.textContent = '暂不切换';
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideKeyPromptModal();
    });

    const goBtn = document.createElement('button');
    goBtn.type = 'button';
    goBtn.className = 'dsh-key-prompt-btn is-primary';
    goBtn.textContent = '前往填写 Key';
    goBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      const targetProvider = keyPromptProvider;
      const cleanLabel = getProviderShortLabel(targetProvider);
      hideKeyPromptModal();
      try {
        const resp = await chrome.runtime.sendMessage({ type: 'OPEN_KEY_SETUP', provider: targetProvider });
        if (resp && resp.ok) {
          diag('已打开设置页，请填写 ' + cleanLabel + ' API Key');
        } else {
          diag('无法自动打开设置页，请点击浏览器工具栏扩展图标配置 ' + cleanLabel + ' API Key');
        }
      } catch (err) {
        diag('无法自动打开设置页，请点击浏览器工具栏扩展图标配置 ' + cleanLabel + ' API Key');
      }
    });

    actions.append(cancelBtn, goBtn);
    dialog.append(head, keyPromptDescEl, note, actions);
    keyPromptEl.appendChild(dialog);
    (document.body || document.documentElement).appendChild(keyPromptEl);
  }

  function showKeyPromptModal(providerKey) {
    ensureKeyPromptModal();
    if (!keyPromptEl) return;
    const preset = PROVIDERS[providerKey] || {};
    const cleanLabel = getProviderShortLabel(providerKey);
    keyPromptProvider = providerKey;
    keyPromptPrevFocus = document.activeElement;
    keyPromptTitleEl.textContent = '配置 ' + cleanLabel + ' API Key';
    keyPromptBadgeEl.textContent = preset.billingTag || '需 Key';
    keyPromptDescEl.textContent = cleanLabel + (providerKey === 'custom'
      ? ' 需要配置接口地址与 API Key。出于安全考虑，请前往扩展设置页完成填写。'
      : ' 为收费翻译接口，需要填入 API Key 后启用。出于安全考虑，请前往扩展设置页完成填写。');
    keyPromptEl.setAttribute('aria-hidden', 'false');
    keyPromptEl.classList.add('is-open');
    const primaryBtn = keyPromptEl.querySelector('.dsh-key-prompt-btn.is-primary');
    if (primaryBtn) primaryBtn.focus();
  }

  async function openKeySetupPage(providerKey) {
    const cleanLabel = getProviderShortLabel(providerKey);
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'OPEN_KEY_SETUP', provider: providerKey });
      if (resp && resp.ok) {
        diag('已打开设置页，请填写 ' + cleanLabel + ' API Key');
      } else {
        const reason = resp && resp.error ? '（' + resp.error + '）' : '';
        diag('无法自动打开设置页' + reason + '，请点击浏览器工具栏扩展图标配置 ' + cleanLabel + ' API Key', true);
      }
    } catch (err) {
      const reason = err && err.message ? '（' + err.message + '）' : '';
      diag('无法自动打开设置页' + reason + '，请点击浏览器工具栏扩展图标配置 ' + cleanLabel + ' API Key', true);
    }
  }

  async function applyProvider(providerKey) {
    hideEngineMenu();
    if (!VALID_PROVIDERS.includes(providerKey)) return;
    const curSettings = settings || DEFAULTS;
    const curProvider = curSettings.provider || DEFAULTS.provider;
    const cleanLabel = getProviderShortLabel(providerKey);
    const needsCustomUrl = providerKey === 'custom' &&
      !normalizeEndpointOrigin(curSettings.customBaseUrl || (curProvider === 'custom' ? curSettings.baseUrl : ''));
    if (isPaidProvider(providerKey)) {
      if (!hasProviderKey(curSettings, providerKey) || needsCustomUrl) {
        await openKeySetupPage(providerKey);
        return;
      }
      if (providerKey === 'custom' && curProvider === 'custom' && (!curSettings.baseUrl || isPresetBaseUrl(curSettings.baseUrl))) {
        await openKeySetupPage(providerKey);
        return;
      }
      if (providerKey !== curProvider) {
        const preset = PROVIDERS[providerKey];
        const patch = (providerKey !== 'custom' && preset)
          ? { provider: providerKey, baseUrl: preset.baseUrl, model: preset.model }
          : { provider: 'custom' };
        const saved = await saveSettings(patch);
        const pub = toPublicSettings(saved);
        applySettingsUpdate(pub);
      }
      await openKeySetupPage(providerKey);
      return;
    }
    if (providerKey === curProvider) {
      diag('当前已使用 Google 翻译');
      return;
    }
    const preset = PROVIDERS[providerKey];
    const patch = preset
      ? { provider: providerKey, baseUrl: preset.baseUrl, model: preset.model }
      : { provider: providerKey };
    const saved = await saveSettings(patch);
    const pub = toPublicSettings(saved);
    applySettingsUpdate(pub);
    diag('已切换翻译接口为 ' + cleanLabel);
  }

  function ensureEngineMenu() {
    if (engineMenuEl) return;
    engineMenuEl = document.createElement('div');
    engineMenuEl.className = 'dsh-mode-menu dsh-engine-menu';
    engineMenuEl.setAttribute('role', 'menu');
    engineMenuEl.style.display = 'none';
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick'].forEach((evName) => {
      engineMenuEl.addEventListener(evName, (e) => e.stopPropagation());
    });
    const descriptions = {
      google: '免费，无需 API Key',
      deepseek: 'deepseek-chat',
      openai: 'gpt-4o-mini',
      custom: 'OpenAI 兼容接口'
    };
    VALID_PROVIDERS.forEach((pKey) => {
      const preset = PROVIDERS[pKey];
      const label = ((preset && preset.label) || pKey).replace(/（.*）/, '');
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'dsh-menu-item dsh-engine-item';
      item.setAttribute('role', 'menuitem');
      item.dataset.provider = pKey;
      const dotSlot = document.createElement('span');
      dotSlot.className = 'dsh-engine-item-dot-slot';
      dotSlot.setAttribute('aria-hidden', 'true');
      const dot = document.createElement('span');
      dot.className = 'dsh-engine-item-dot';
      dotSlot.appendChild(dot);
      const txt = document.createElement('div');
      txt.className = 'dsh-menu-item-text';
      const tEl = document.createElement('div');
      tEl.className = 'dsh-menu-item-title';
      tEl.textContent = label;
      txt.appendChild(tEl);
      const desc = descriptions[pKey] || '';
      if (desc) {
        const dEl = document.createElement('div');
        dEl.className = 'dsh-menu-item-desc';
        dEl.textContent = desc;
        txt.appendChild(dEl);
      }
      const badge = document.createElement('span');
      badge.className = 'dsh-engine-item-badge';
      item.append(dotSlot, txt, badge);
      item.addEventListener('click', (e) => {
        e.stopPropagation();
        applyProvider(pKey).catch((err) => {
          diag('切换翻译接口失败：' + (err && err.message ? err.message : String(err)));
        });
      });
      engineMenuEl.appendChild(item);
    });
    (document.body || document.documentElement).appendChild(engineMenuEl);
    refreshEngineMenu();
  }

  function showEngineMenu(anchor) {
    if (!engineMenuEl) ensureEngineMenu();
    if (!engineMenuEl || !anchor) return;
    const r = anchor.getBoundingClientRect();
    hideModeMenu();
    hideDisplayMenu();
    refreshEngineMenu();
    engineMenuEl.style.visibility = 'hidden';
    engineMenuEl.style.display = 'block';
    const mw = engineMenuEl.offsetWidth || 248;
    const mh = engineMenuEl.offsetHeight || 196;
    const openUp = r.bottom + 8 + mh > window.innerHeight - 8 && r.top > mh + 16;
    engineMenuEl.style.position = 'fixed';
    engineMenuEl.style.bottom = 'auto';
    engineMenuEl.style.top = Math.round(
      openUp ? Math.max(8, r.top - mh - 8) : Math.min(window.innerHeight - mh - 8, r.bottom + 8)
    ) + 'px';
    engineMenuEl.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw))) + 'px';
    engineMenuEl.style.visibility = '';
    if (anchor === learnEngineEl) {
      anchor.classList.add('is-open');
      anchor.setAttribute('aria-expanded', 'true');
    }
  }

  function refreshTranslateButton() {
    if (!translateBtnEl) return;
    translateBtnEl.classList.toggle('on', !!enabled);
    if (stageModeBtnEl) {
      stageModeBtnEl.style.display = enabled ? 'inline-flex' : 'none';
      syncStageModeButton();
    }
    if (!modeMenuEl) return;
    modeMenuEl.querySelectorAll('.dsh-menu-item[data-mode]').forEach((it) => {
      it.classList.toggle('on', it.dataset.mode === mode);
    });
    refreshModeMenuProvider();
    refreshModeMenuDisplay();
  }

  function applyMode(m) {
    mode = m;
    enabled = m !== 'off';
    autoPausedKey = null;
    clearPlayerSlotRect();
    if (!enabled) repeatOn = false;
    settings = Object.assign({}, settings || {}, { mode: m, enabled });
    saveSettings({ mode: m, enabled });
    hideModeMenu();
    hideDisplayMenu();
    if (speedPanelEl) speedPanelEl.style.display = 'none';
    if (!isVideoPage()) {
      hideVideoChrome();
      refreshTranslateButton();
      return;
    }
    if (enabled) {
      if (!sentences.length) acquireAndLoad();
      start();
      if (sentences.length) {
        buildList();
        lastRenderKey = null;
        lastActiveKey = null;
        const curIdx = Math.max(0, currentSentenceIndex());
        updateBottom(curIdx);
        if (mode === 'learning') lastActiveKey = sentences[curIdx].key;
        else highlightActive(curIdx);
      }
    } else {
      stop();
    }
    refreshTranslateButton();
  }

  function ensureModeMenu() {
    if (modeMenuEl) return;
    modeMenuEl = document.createElement('div');
    modeMenuEl.className = 'dsh-mode-menu';
    modeMenuEl.style.display = 'none';
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick'].forEach((evName) => {
      modeMenuEl.addEventListener(evName, (e) => e.stopPropagation());
    });
    const head = document.createElement('div');
    head.className = 'dsh-mode-menu-head';
    const brandDot = document.createElement('span');
    brandDot.className = 'dsh-mode-menu-brand-dot';
    brandDot.setAttribute('aria-hidden', 'true');
    const headTitle = document.createElement('span');
    headTitle.className = 'dsh-mode-menu-title';
    headTitle.textContent = '双语字幕';
    const headVer = document.createElement('span');
    headVer.className = 'dsh-mode-menu-badge';
    headVer.textContent = '快捷菜单';
    head.append(brandDot, headTitle, headVer);
    modeMenuEl.appendChild(head);
    const mk = (title, desc, m, iconPath) => {
      const d = document.createElement('button');
      d.type = 'button';
      d.className = 'dsh-menu-item';
      d.dataset.mode = m;
      const ic = document.createElement('div');
      ic.className = 'dsh-menu-item-icon';
      ic.appendChild(makeSvg('0 0 24 24', 16, [iconPath]));
      const txt = document.createElement('div');
      txt.className = 'dsh-menu-item-text';
      const tEl = document.createElement('div');
      tEl.className = 'dsh-menu-item-title';
      tEl.textContent = title;
      txt.appendChild(tEl);
      if (desc) {
        const dEl = document.createElement('div');
        dEl.className = 'dsh-menu-item-desc';
        dEl.textContent = desc;
        txt.appendChild(dEl);
      }
      const tail = document.createElement('span');
      tail.className = 'dsh-menu-item-check';
      tail.setAttribute('aria-hidden', 'true');
      if (m !== 'off') {
        tail.appendChild(makeSvg('0 0 24 24', 14, [ICONS.check]));
      }
      d.append(ic, txt, tail);
      d.addEventListener('click', (e) => { e.stopPropagation(); applyMode(m); });
      modeMenuEl.appendChild(d);
    };
    mk('学习模式', '视频底部双语字幕 · 保留原生界面', 'learning', ICONS.learnIcon);
    mk('经典模式', '双栏字幕 · 底部大字 · 金色高亮', 'legacy', ICONS.modeSwitch);
    const sep = document.createElement('div');
    sep.className = 'dsh-menu-sep';
    modeMenuEl.appendChild(sep);
    const providerRow = document.createElement('button');
    providerRow.type = 'button';
    providerRow.className = 'dsh-menu-item dsh-menu-provider-row';
    const pIcon = document.createElement('div');
    pIcon.className = 'dsh-menu-item-icon';
    pIcon.appendChild(makeSvg('0 0 24 24', 16, [ICONS.translateEngine]));
    const pTxt = document.createElement('div');
    pTxt.className = 'dsh-menu-item-text';
    const pTitle = document.createElement('div');
    pTitle.className = 'dsh-menu-item-title';
    pTitle.textContent = '翻译接口';
    modeMenuProviderDescEl = document.createElement('div');
    modeMenuProviderDescEl.className = 'dsh-menu-item-desc';
    pTxt.append(pTitle, modeMenuProviderDescEl);
    const pChev = document.createElement('span');
    pChev.className = 'dsh-menu-provider-chevron';
    pChev.setAttribute('aria-hidden', 'true');
    pChev.appendChild(makeSvg('0 0 24 24', 14, [ICONS.chevronDown]));
    providerRow.append(pIcon, pTxt, pChev);
    providerRow.addEventListener('click', (e) => {
      e.stopPropagation();
      showEngineMenu(providerRow);
    });
    modeMenuEl.appendChild(providerRow);
    refreshModeMenuProvider();
    const displayRow = document.createElement('button');
    displayRow.type = 'button';
    displayRow.className = 'dsh-menu-item dsh-menu-display-row';
    const dIcon = document.createElement('div');
    dIcon.className = 'dsh-menu-item-icon';
    dIcon.appendChild(makeSvg('0 0 24 24', 16, [ICONS.displaySliders]));
    const dTxt = document.createElement('div');
    dTxt.className = 'dsh-menu-item-text';
    const dTitle = document.createElement('div');
    dTitle.className = 'dsh-menu-item-title';
    dTitle.textContent = '字幕显示';
    modeMenuDisplayDescEl = document.createElement('div');
    modeMenuDisplayDescEl.className = 'dsh-menu-item-desc';
    dTxt.append(dTitle, modeMenuDisplayDescEl);
    const dChev = document.createElement('span');
    dChev.className = 'dsh-menu-display-chevron';
    dChev.setAttribute('aria-hidden', 'true');
    dChev.appendChild(makeSvg('0 0 24 24', 14, [ICONS.chevronDown]));
    displayRow.append(dIcon, dTxt, dChev);
    displayRow.addEventListener('click', (e) => {
      e.stopPropagation();
      showDisplayMenu(displayRow);
    });
    modeMenuEl.appendChild(displayRow);
    refreshModeMenuDisplay();
    const sep2 = document.createElement('div');
    sep2.className = 'dsh-menu-sep';
    modeMenuEl.appendChild(sep2);
    mk('关闭翻译', '退出当前翻译视图', 'off', ICONS.close);
    (document.body || document.documentElement).appendChild(modeMenuEl);
  }

  function showModeMenu(anchor) {
    if (!modeMenuEl) ensureModeMenu();
    if (!modeMenuEl || !anchor) return;
    lastModeMenuAnchor = anchor;
    hideEngineMenu();
    hideDisplayMenu();
    refreshModeMenuProvider();
    refreshModeMenuDisplay();
    const r = anchor.getBoundingClientRect();
    modeMenuEl.style.visibility = 'hidden';
    modeMenuEl.style.display = 'block';
    const mw = modeMenuEl.offsetWidth || 256;
    const mh = modeMenuEl.offsetHeight || 220;
    const openUp = r.bottom + 8 + mh > window.innerHeight - 8 && r.top > mh + 16;
    modeMenuEl.style.position = 'fixed';
    modeMenuEl.style.bottom = 'auto';
    modeMenuEl.style.top = Math.round(
      openUp ? Math.max(8, r.top - mh - 8) : Math.min(window.innerHeight - mh - 8, r.bottom + 8)
    ) + 'px';
    modeMenuEl.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw))) + 'px';
    modeMenuEl.style.visibility = '';
    const openedByStage = anchor === stageModeBtnEl;
    if (stageModeBtnEl) {
      stageModeBtnEl.classList.toggle('is-open', openedByStage);
      stageModeBtnEl.setAttribute('aria-expanded', openedByStage ? 'true' : 'false');
    }
  }

  function syncDisplayMenuFromSettings(force) {
    refreshModeMenuDisplay();
    if (!displayMenuControls) return;
    if (applyingLocalDisplayMenu) return;
    if (!force && Date.now() - lastLocalDisplayMenuEditAt < 400) return;
    const s = settings || DEFAULTS;
    const fontSize = Math.round(clampDisplayNumber(s.fontSize, 14, 36, DEFAULTS.fontSize));
    const opacityPct = Math.round(clampDisplayNumber(s.backgroundOpacity, 0, 1, DEFAULTS.backgroundOpacity) * 100);
    const bottomOffset = Math.round(clampDisplayNumber(s.bottomOffset, 0, 200, DEFAULTS.bottomOffset));
    const origColor = normalizeDisplayColor(s.originalColor, DEFAULTS.originalColor);
    const transColor = normalizeDisplayColor(s.translationColor, DEFAULTS.translationColor);
    const c = displayMenuControls;
    c.showOriginalEl.checked = s.showOriginal !== false;
    c.showTranslationEl.checked = s.showTranslation !== false;
    c.fontSizeRangeEl.value = String(fontSize);
    c.fontSizeBadgeEl.textContent = fontSize + 'px';
    c.bgOpacityRangeEl.value = String(opacityPct);
    c.bgOpacityBadgeEl.textContent = opacityPct + '%';
    if (force || document.activeElement !== c.bottomOffsetNumEl) {
      c.bottomOffsetNumEl.value = String(bottomOffset);
    }
    c.bottomOffsetRangeEl.value = String(bottomOffset);
    c.origColorInputEl.value = origColor;
    c.origColorHexEl.textContent = origColor.toUpperCase();
    c.transColorInputEl.value = transColor;
    c.transColorHexEl.textContent = transColor.toUpperCase();
  }

  function ensureDisplayMenu() {
    if (displayMenuEl) return;
    displayMenuEl = document.createElement('div');
    displayMenuEl.className = 'dsh-mode-menu dsh-display-menu';
    displayMenuEl.setAttribute('role', 'dialog');
    displayMenuEl.setAttribute('aria-label', '字幕显示设置');
    displayMenuEl.style.display = 'none';
    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick', 'click', 'keydown'].forEach((evName) => {
      displayMenuEl.addEventListener(evName, (e) => {
        e.stopPropagation();
        if (evName === 'keydown' && e.key === 'Escape') {
          e.preventDefault();
          e.stopImmediatePropagation();
          hideDisplayMenu();
        }
      });
    });

    const head = document.createElement('div');
    head.className = 'dsh-disp-head';
    const backBtn = document.createElement('button');
    backBtn.type = 'button';
    backBtn.className = 'dsh-disp-back';
    backBtn.setAttribute('aria-label', '返回');
    backBtn.textContent = '←';
    backBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      hideDisplayMenu();
      const target = (lastModeMenuAnchor && lastModeMenuAnchor.isConnected) ? lastModeMenuAnchor : translateBtnEl;
      if (target) showModeMenu(target);
    });
    const titleEl = document.createElement('span');
    titleEl.className = 'dsh-disp-title';
    titleEl.textContent = '字幕显示';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'dsh-disp-reset';
    resetBtn.textContent = '恢复默认';
    head.append(backBtn, titleEl, resetBtn);

    const mkToggle = (labelText) => {
      const chip = document.createElement('label');
      chip.className = 'dsh-disp-toggle-chip';
      const lbl = document.createElement('span');
      lbl.className = 'dsh-disp-toggle-label';
      lbl.textContent = labelText;
      const sw = document.createElement('span');
      sw.className = 'dsh-disp-switch';
      const input = document.createElement('input');
      input.type = 'checkbox';
      const slider = document.createElement('span');
      slider.className = 'dsh-disp-slider';
      sw.append(input, slider);
      chip.append(lbl, sw);
      return { chip, input };
    };
    const toggleGrid = document.createElement('div');
    toggleGrid.className = 'dsh-disp-toggle-grid';
    const origToggle = mkToggle('显示原文');
    const transToggle = mkToggle('显示译文');
    toggleGrid.append(origToggle.chip, transToggle.chip);

    const card = document.createElement('div');
    card.className = 'dsh-disp-card';

    const fontGroup = document.createElement('div');
    fontGroup.className = 'dsh-disp-group';
    const fontHead = document.createElement('div');
    fontHead.className = 'dsh-disp-row-head';
    const fontLabel = document.createElement('label');
    fontLabel.className = 'dsh-disp-label';
    fontLabel.htmlFor = 'dsh-disp-font-size';
    fontLabel.textContent = '字号';
    const fontSizeBadgeEl = document.createElement('span');
    fontSizeBadgeEl.className = 'dsh-disp-badge';
    fontHead.append(fontLabel, fontSizeBadgeEl);
    const fontSizeRangeEl = document.createElement('input');
    fontSizeRangeEl.type = 'range';
    fontSizeRangeEl.id = 'dsh-disp-font-size';
    fontSizeRangeEl.className = 'dsh-disp-range';
    fontSizeRangeEl.min = '14';
    fontSizeRangeEl.max = '36';
    fontSizeRangeEl.step = '1';
    fontGroup.append(fontHead, fontSizeRangeEl);

    const opacityGroup = document.createElement('div');
    opacityGroup.className = 'dsh-disp-group';
    const opacityHead = document.createElement('div');
    opacityHead.className = 'dsh-disp-row-head';
    const opacityLabel = document.createElement('label');
    opacityLabel.className = 'dsh-disp-label';
    opacityLabel.htmlFor = 'dsh-disp-bg-opacity';
    opacityLabel.textContent = '背景不透明度';
    const bgOpacityBadgeEl = document.createElement('span');
    bgOpacityBadgeEl.className = 'dsh-disp-badge';
    opacityHead.append(opacityLabel, bgOpacityBadgeEl);
    const bgOpacityRangeEl = document.createElement('input');
    bgOpacityRangeEl.type = 'range';
    bgOpacityRangeEl.id = 'dsh-disp-bg-opacity';
    bgOpacityRangeEl.className = 'dsh-disp-range';
    bgOpacityRangeEl.min = '0';
    bgOpacityRangeEl.max = '100';
    bgOpacityRangeEl.step = '1';
    opacityGroup.append(opacityHead, bgOpacityRangeEl);

    const offsetGroup = document.createElement('div');
    offsetGroup.className = 'dsh-disp-group';
    const offsetHead = document.createElement('div');
    offsetHead.className = 'dsh-disp-row-head';
    const offsetLabel = document.createElement('label');
    offsetLabel.className = 'dsh-disp-label';
    offsetLabel.htmlFor = 'dsh-disp-bottom-offset';
    offsetLabel.textContent = '距底部偏移';
    const offsetNumWrap = document.createElement('div');
    offsetNumWrap.className = 'dsh-disp-num-wrap';
    const bottomOffsetNumEl = document.createElement('input');
    bottomOffsetNumEl.type = 'number';
    bottomOffsetNumEl.id = 'dsh-disp-bottom-offset';
    bottomOffsetNumEl.className = 'dsh-disp-num';
    bottomOffsetNumEl.min = '0';
    bottomOffsetNumEl.max = '200';
    bottomOffsetNumEl.step = '1';
    const offsetUnit = document.createElement('span');
    offsetUnit.textContent = 'px';
    offsetNumWrap.append(bottomOffsetNumEl, offsetUnit);
    offsetHead.append(offsetLabel, offsetNumWrap);
    const bottomOffsetRangeEl = document.createElement('input');
    bottomOffsetRangeEl.type = 'range';
    bottomOffsetRangeEl.className = 'dsh-disp-range';
    bottomOffsetRangeEl.min = '0';
    bottomOffsetRangeEl.max = '200';
    bottomOffsetRangeEl.step = '1';
    bottomOffsetRangeEl.setAttribute('aria-label', '距底部偏移');
    offsetGroup.append(offsetHead, bottomOffsetRangeEl);
    card.append(fontGroup, opacityGroup, offsetGroup);

    const mkColor = (labelText) => {
      const colorCard = document.createElement('label');
      colorCard.className = 'dsh-disp-color-card';
      const meta = document.createElement('span');
      meta.className = 'dsh-disp-color-meta';
      const lbl = document.createElement('span');
      lbl.className = 'dsh-disp-color-label';
      lbl.textContent = labelText;
      const hex = document.createElement('span');
      hex.className = 'dsh-disp-color-hex';
      meta.append(lbl, hex);
      const swatch = document.createElement('span');
      swatch.className = 'dsh-disp-color-swatch';
      const input = document.createElement('input');
      input.type = 'color';
      swatch.appendChild(input);
      colorCard.append(meta, swatch);
      return { colorCard, hex, input };
    };
    const colorGrid = document.createElement('div');
    colorGrid.className = 'dsh-disp-color-grid';
    const origColorCtrl = mkColor('原文颜色');
    const transColorCtrl = mkColor('译文颜色');
    colorGrid.append(origColorCtrl.colorCard, transColorCtrl.colorCard);

    const hintEl = document.createElement('div');
    hintEl.className = 'dsh-disp-hint';
    hintEl.textContent = '调整立即生效，无需刷新视频';

    displayMenuEl.append(head, toggleGrid, card, colorGrid, hintEl);
    displayMenuControls = {
      showOriginalEl: origToggle.input,
      showTranslationEl: transToggle.input,
      fontSizeRangeEl,
      fontSizeBadgeEl,
      bgOpacityRangeEl,
      bgOpacityBadgeEl,
      bottomOffsetNumEl,
      bottomOffsetRangeEl,
      origColorInputEl: origColorCtrl.input,
      origColorHexEl: origColorCtrl.hex,
      transColorInputEl: transColorCtrl.input,
      transColorHexEl: transColorCtrl.hex
    };

    const collectDisplayPatch = () => {
      const parsedOffset = parseInt(bottomOffsetNumEl.value, 10);
      const bottomOffset = Number.isFinite(parsedOffset)
        ? Math.round(clampDisplayNumber(parsedOffset, 0, 200, DEFAULTS.bottomOffset))
        : DEFAULTS.bottomOffset;
      return {
        showOriginal: origToggle.input.checked,
        showTranslation: transToggle.input.checked,
        fontSize: Math.round(clampDisplayNumber(parseInt(fontSizeRangeEl.value, 10), 14, 36, DEFAULTS.fontSize)),
        originalColor: normalizeDisplayColor(origColorCtrl.input.value, DEFAULTS.originalColor),
        translationColor: normalizeDisplayColor(transColorCtrl.input.value, DEFAULTS.translationColor),
        backgroundOpacity: clampDisplayNumber(parseInt(bgOpacityRangeEl.value, 10) / 100, 0, 1, DEFAULTS.backgroundOpacity),
        bottomOffset
      };
    };

    const updateLocalReadouts = (patch) => {
      const pct = Math.round(patch.backgroundOpacity * 100);
      fontSizeBadgeEl.textContent = patch.fontSize + 'px';
      bgOpacityBadgeEl.textContent = pct + '%';
      bottomOffsetRangeEl.value = String(patch.bottomOffset);
      origColorCtrl.hex.textContent = patch.originalColor.toUpperCase();
      transColorCtrl.hex.textContent = patch.translationColor.toUpperCase();
    };

    const commitDisplayPatch = (immediate, overridePatch) => {
      const patch = overridePatch || collectDisplayPatch();
      lastLocalDisplayMenuEditAt = Date.now();
      updateLocalReadouts(patch);
      applyingLocalDisplayMenu = true;
      try {
        applySettingsUpdate(Object.assign({}, settings || DEFAULTS, patch));
      } finally {
        applyingLocalDisplayMenu = false;
      }
      if (displayMenuSaveTimer) {
        clearTimeout(displayMenuSaveTimer);
        displayMenuSaveTimer = 0;
      }
      const runSave = () => {
        saveSettings(patch).catch((err) => {
          diag('保存字幕样式失败：' + (err && err.message ? err.message : String(err)));
        });
      };
      if (immediate) {
        runSave();
      } else {
        displayMenuSaveTimer = setTimeout(() => {
          displayMenuSaveTimer = 0;
          runSave();
        }, 60);
      }
    };

    origToggle.input.addEventListener('change', () => commitDisplayPatch(true));
    transToggle.input.addEventListener('change', () => commitDisplayPatch(true));
    fontSizeRangeEl.addEventListener('input', () => commitDisplayPatch(false));
    bgOpacityRangeEl.addEventListener('input', () => commitDisplayPatch(false));
    origColorCtrl.input.addEventListener('input', () => commitDisplayPatch(false));
    transColorCtrl.input.addEventListener('input', () => commitDisplayPatch(false));
    bottomOffsetRangeEl.addEventListener('input', () => {
      bottomOffsetNumEl.value = bottomOffsetRangeEl.value;
      commitDisplayPatch(false);
    });
    bottomOffsetNumEl.addEventListener('input', () => {
      const parsed = parseInt(bottomOffsetNumEl.value, 10);
      if (Number.isFinite(parsed)) {
        const clamped = Math.round(clampDisplayNumber(parsed, 0, 200, DEFAULTS.bottomOffset));
        bottomOffsetRangeEl.value = String(clamped);
        commitDisplayPatch(false);
      }
    });
    bottomOffsetNumEl.addEventListener('blur', () => {
      const parsed = parseInt(bottomOffsetNumEl.value, 10);
      const clamped = Math.round(clampDisplayNumber(parsed, 0, 200, DEFAULTS.bottomOffset));
      bottomOffsetNumEl.value = String(clamped);
      bottomOffsetRangeEl.value = String(clamped);
      commitDisplayPatch(true);
    });
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const defaultPatch = {
        showOriginal: DEFAULTS.showOriginal,
        showTranslation: DEFAULTS.showTranslation,
        fontSize: DEFAULTS.fontSize,
        originalColor: DEFAULTS.originalColor,
        translationColor: DEFAULTS.translationColor,
        backgroundOpacity: DEFAULTS.backgroundOpacity,
        bottomOffset: DEFAULTS.bottomOffset
      };
      origToggle.input.checked = defaultPatch.showOriginal !== false;
      transToggle.input.checked = defaultPatch.showTranslation !== false;
      fontSizeRangeEl.value = String(defaultPatch.fontSize);
      bgOpacityRangeEl.value = String(Math.round(defaultPatch.backgroundOpacity * 100));
      bottomOffsetNumEl.value = String(defaultPatch.bottomOffset);
      bottomOffsetRangeEl.value = String(defaultPatch.bottomOffset);
      origColorCtrl.input.value = defaultPatch.originalColor;
      transColorCtrl.input.value = defaultPatch.translationColor;
      commitDisplayPatch(true, defaultPatch);
    });

    (document.body || document.documentElement).appendChild(displayMenuEl);
    syncDisplayMenuFromSettings(true);
  }

  function showDisplayMenu(anchor) {
    if (!displayMenuEl) ensureDisplayMenu();
    if (!displayMenuEl) return;
    const rectTarget = anchor || lastModeMenuAnchor || translateBtnEl;
    let r = rectTarget && typeof rectTarget.getBoundingClientRect === 'function'
      ? rectTarget.getBoundingClientRect()
      : null;
    if ((!r || (r.width === 0 && r.height === 0)) && lastModeMenuAnchor && typeof lastModeMenuAnchor.getBoundingClientRect === 'function') {
      r = lastModeMenuAnchor.getBoundingClientRect();
    }
    if (!r) return;
    hideEngineMenu();
    hideModeMenu();
    syncDisplayMenuFromSettings(true);
    displayMenuEl.style.visibility = 'hidden';
    displayMenuEl.style.display = 'block';
    const mw = displayMenuEl.offsetWidth || 288;
    const mh = displayMenuEl.offsetHeight || 420;
    const openUp = r.bottom + 8 + mh > window.innerHeight - 8 && r.top > mh + 16;
    displayMenuEl.style.position = 'fixed';
    displayMenuEl.style.bottom = 'auto';
    displayMenuEl.style.top = Math.round(
      openUp ? Math.max(8, r.top - mh - 8) : Math.max(8, Math.min(window.innerHeight - mh - 8, r.bottom + 8))
    ) + 'px';
    displayMenuEl.style.left = Math.round(Math.max(8, Math.min(window.innerWidth - mw - 8, r.right - mw))) + 'px';
    displayMenuEl.style.visibility = '';
    if (lastModeMenuAnchor === stageModeBtnEl && stageModeBtnEl) {
      stageModeBtnEl.classList.add('is-open');
      stageModeBtnEl.setAttribute('aria-expanded', 'true');
    }
  }

  function ensureStageModeButton() {
    if (stageModeBtnEl) return stageModeBtnEl;
    stageModeBtnEl = document.createElement('button');
    stageModeBtnEl.id = 'dsh-stage-mode-btn';
    stageModeBtnEl.type = 'button';
    stageModeBtnEl.className = 'dsh-stage-mode-btn';
    stageModeBtnEl.title = '切换翻译模式';
    stageModeBtnEl.setAttribute('aria-haspopup', 'menu');
    stageModeBtnEl.setAttribute('aria-expanded', 'false');
    stageModeIconEl = document.createElement('span');
    stageModeIconEl.className = 'dsh-stage-mode-icon';
    stageModeIconEl.setAttribute('aria-hidden', 'true');
    stageModeLabelEl = document.createElement('span');
    stageModeLabelEl.className = 'dsh-stage-mode-label';
    stageModeLabelEl.textContent = '经典模式';
    const chevronEl = document.createElement('span');
    chevronEl.className = 'dsh-stage-mode-chevron';
    chevronEl.setAttribute('aria-hidden', 'true');
    chevronEl.appendChild(makeSvg('0 0 24 24', 14, [ICONS.chevronDown]));
    stageModeBtnEl.append(stageModeIconEl, stageModeLabelEl, chevronEl);
    stageModeBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = (modeMenuEl && modeMenuEl.style.display !== 'none' && stageModeBtnEl.classList.contains('is-open')) ||
        (displayMenuEl && displayMenuEl.style.display !== 'none');
      if (isOpen) {
        hideModeMenu();
        hideDisplayMenu();
        return;
      }
      showModeMenu(stageModeBtnEl);
    });
    syncStageModeButton();
    return stageModeBtnEl;
  }

  function findNativeFullscreenButton() {
    return document.querySelector('#movie_player .ytp-fullscreen-button') ||
      document.querySelector('.ytp-fullscreen-button');
  }

  function placeTranslateButtonInNativeChrome() {
    if (!translateBtnEl) return false;
    const fullscreen = findNativeFullscreenButton();
    const host = fullscreen && fullscreen.parentElement;
    if (fullscreen && host) {
      if (translateBtnEl.parentElement !== host || translateBtnEl.previousElementSibling !== fullscreen) {
        fullscreen.after(translateBtnEl);
      }
      translateBtnEl.classList.remove('in-stage');
      return true;
    }
    const meta = document.querySelector('ytd-watch-metadata');
    const title = meta && (meta.querySelector('#title') || meta.querySelector('h1'));
    const fallback = title || (meta && meta.firstElementChild);
    if (fallback) {
      if (translateBtnEl.parentElement !== fallback.parentElement || translateBtnEl.previousElementSibling !== fallback) {
        fallback.after(translateBtnEl);
      }
      translateBtnEl.classList.remove('in-stage');
      return true;
    }
    return false;
  }

  function syncTranslateButtonPlacement() {
    if (!translateBtnEl) return false;
    const stageActive = document.documentElement.classList.contains('dsh-stage-active');
    if (stageActive) {
      if (!stageEl) ensureStage();
      if (stageEl && translateBtnEl.parentElement !== stageEl) {
        stageEl.appendChild(translateBtnEl);
      }
      const placed = !!stageEl && translateBtnEl.parentElement === stageEl;
      translateBtnEl.classList.toggle('in-stage', placed);
      return placed;
    }
    return placeTranslateButtonInNativeChrome();
  }

  function mountTranslateButton() {
    if (translateBtnEl && translateBtnEl.isConnected) {
      const beforeParent = translateBtnEl.parentElement;
      const beforePrev = translateBtnEl.previousElementSibling;
      syncTranslateButtonPlacement();
      if (translateBtnEl.parentElement !== beforeParent || translateBtnEl.previousElementSibling !== beforePrev) {
        refreshTranslateButton();
      }
      return true;
    }

    translateBtnEl = document.createElement('div');
    translateBtnEl.id = 'dsh-translate-btn';
    translateBtnEl.className = 'dsh-translate-btn';
    translateBtnEl.dataset.build = '20261118.22';
    const inner = document.createElement('div');
    inner.className = 'dsh-translate-btn-inner';
    const logo = document.createElement('img');
    logo.className = 'dsh-translate-logo';
    logo.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48">' +
      '<rect width="48" height="48" rx="13" fill="#ffc862"/>' +
      '<path fill="#fff" d="M12 12h24v6H30v20h-12V18h-6z"/></svg>'
    );
    logo.alt = '双语字幕';
    logo.draggable = false;
    inner.appendChild(logo);
    translateBtnEl.appendChild(inner);

    ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'dblclick'].forEach((evName) => {
      translateBtnEl.addEventListener(evName, (e) => e.stopPropagation());
    });
    translateBtnEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = (modeMenuEl && modeMenuEl.style.display !== 'none') ||
        (displayMenuEl && displayMenuEl.style.display !== 'none');
      if (open) { hideModeMenu(); hideDisplayMenu(); return; }
      showModeMenu(translateBtnEl);
    });

    ensureModeMenu();
    ensureStageModeButton();
    if (!syncTranslateButtonPlacement()) {
      (document.body || document.documentElement).appendChild(translateBtnEl);
    }
    refreshTranslateButton();
    return true;
  }

  function scheduleMount() {
    if (!isVideoPage()) {
      hideVideoChrome();
      return;
    }
    mountTranslateButton();
    if (mountTimer) return;
    mountTimer = setInterval(() => { mountTranslateButton(); }, 1000);
  }

  function hideVideoChrome() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    if (mountTimer) { clearInterval(mountTimer); mountTimer = null; }
    if (slotResizeObs) { slotResizeObs.disconnect(); slotResizeObs = null; }
    cancelNativePlayerLayoutSync();
    nativeLayoutSyncPending = false;
    if (overlayOffsetObs) { overlayOffsetObs.disconnect(); overlayOffsetObs = null; }
    overlayOffsetTarget = null;
    overlayOffsetChrome = null;
    if (overlayOffsetRaf) { cancelAnimationFrame(overlayOffsetRaf); overlayOffsetRaf = 0; }
    if (displayMenuSaveTimer) { clearTimeout(displayMenuSaveTimer); displayMenuSaveTimer = 0; }
    restorePageLayout();
    [translateBtnEl, modeMenuEl, displayMenuEl, engineMenuEl, stageModeBtnEl, stageEl, bottomEl, diagEl, speedPanelEl].forEach((el) => {
      if (el && el.isConnected) el.remove();
    });
    document.documentElement.classList.remove(
      'dsh-stage-active',
      'dsh-legacy-mode',
      'dsh-learning-mode',
      'dsh-hide-native-cc',
      'dsh-video-paused'
    );
    document.documentElement.style.removeProperty('--dsh-stage-width');
    document.documentElement.style.removeProperty('--dsh-stage-height');
    translateBtnEl = null;
    modeMenuEl = null;
    displayMenuEl = null;
    displayMenuControls = null;
    engineMenuEl = null;
    modeMenuProviderDescEl = null;
    modeMenuDisplayDescEl = null;
    lastModeMenuAnchor = null;
    lastLocalDisplayMenuEditAt = 0;
    lastOverlayControlsBottom = '';
    stageModeBtnEl = null;
    stageModeIconEl = null;
    stageModeLabelEl = null;
    stageEl = null;
    bottomEl = null;
    bottomOrigEl = null;
    bottomTransEl = null;
    overlayEl = null;
    listEl = null;
    itemEls = [];
    legacyViewEl = null;
    learningViewEl = null;
    legacySubAreaEl = null;
    learnSubAreaEl = null;
    captionHostEl = null;
    legacySlotEl = null;
    learnSlotEl = null;
    learnVidStage = null;
    legacyCtlEl = null;
    legacyTimeEl = null;
    legacyIdxEl = null;
    legacyPlayEl = null;
    legacyMuteEl = null;
    legacySpeedBtnEl = null;
    learnCtlEl = null;
    learnSidebarEl = null;
    learnListEl = null;
    learnTabCountEl = null;
    learnAuraEl = null;
    learnNavTitleEl = null;
    learnNavChannelEl = null;
    learnEngineEl = null;
    learnNavRightEl = null;
    learnEngineProviderEl = null;
    learnEngineLangEl = null;
    learnTimeEl = null;
    learnPlayEl = null;
    learnMuteEl = null;
    learnSpeedBtnEl = null;
    learnIdxEl = null;
    speedPanelEl = null;
    speedSliderEl = null;
    speedValueEl = null;
    diagEl = null;
    diagHideTimer = null;
    wordEls = [];
    wordTimes = [];
    resetWordHighlightState();
    lastSyncedMp = null;
    lastSlotRectKey = '';
    pendingStageSync = false;
  }

  function isVideoPage() {
    return !!getVideoIdFromUrl();
  }

  function safeStart() {
    if (!isVideoPage()) {
      hideVideoChrome();
      return;
    }
    start();
  }

  /* ---------------- 底部双语字幕（经典模式 / 学习模式） ---------------- */
  function getVideoMeta() {
    const title = (document.title || 'YouTube').replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube.*$/, '');
    const chEl = document.querySelector('ytd-channel-name #text a, ytd-channel-name #text');
    const channel = (chEl && chEl.textContent || '').trim();
    const thumb = currentVideoId ? ('https://i.ytimg.com/vi/' + currentVideoId + '/mqdefault.jpg') : '';
    return { title: title || 'YouTube', channel, thumb };
  }

  function makeCtlBtn(cls, viewBox, size, path, title, onClick) {
    const b = document.createElement('button');
    b.className = cls;
    b.type = 'button';
    if (title) b.title = title;
    const paths = Array.isArray(path) ? path : [path];
    b.dataset.iconKey = size + ':' + (Array.isArray(path) ? 'multi:' + paths.length : path);
    b.appendChild(makeSvg(viewBox, size, paths));
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
    return b;
  }

  function buildTrancyControlBar(targetEl) {
    const row = document.createElement('div');
    row.className = 'dsh-tdict-controls';

    const startGroup = document.createElement('div');
    startGroup.className = 'dsh-tdict-group start';
    const playBtn = makeCtlBtn('dsh-tdict-btn play', '0 0 24 24', 20, ICONS.play, '播放/暂停 (K)', togglePlay);
    const prevBtn = makeCtlBtn('dsh-tdict-btn', '0 0 24 24', 20, ICONS.prev, '上一句 (←)', () => seekLearn(-1));
    const nextBtn = makeCtlBtn('dsh-tdict-btn', '0 0 24 24', 20, ICONS.next, '下一句 (→)', () => seekLearn(1));
    const rewindBtn = makeCtlBtn('dsh-tdict-btn', '0 0 24 24', 20, ICONS.rewind2, '后退 2 秒 (P)', () => rewindVideo(2));
    const timeEl = document.createElement('span');
    timeEl.className = 'dsh-tdict-progress';
    timeEl.textContent = '00:00 / 00:00';
    startGroup.append(playBtn, prevBtn, nextBtn, rewindBtn, timeEl);

    const centerGroup = document.createElement('div');

    const endGroup = document.createElement('div');
    endGroup.className = 'dsh-tdict-group end';
    const idxEl = document.createElement('span');
    idxEl.className = 'dsh-tdict-progress';
    idxEl.textContent = '0 / 0';
    const split = document.createElement('div');
    split.className = 'dsh-tdict-split';
    const muteBtn = makeCtlBtn('dsh-tdict-btn', '0 0 24 24', 18, ICONS.volumeOn, '静音', toggleMute);
    const speedBtn = document.createElement('button');
    speedBtn.className = 'dsh-tdict-btn text';
    speedBtn.type = 'button';
    speedBtn.textContent = '1x';
    speedBtn.title = '播放速度 (E/W)';
    speedBtn.addEventListener('click', (e) => { e.stopPropagation(); toggleSpeedPanel(); });
    const fsBtn = makeCtlBtn('dsh-tdict-btn', '0 0 24 24', 18, ICONS.fullscreen, '全屏', toggleStageFullscreen);
    split.append(muteBtn, speedBtn, fsBtn);
    endGroup.append(idxEl, split);

    row.append(startGroup, centerGroup, endGroup);
    targetEl.appendChild(row);
    return { playBtn, timeEl, idxEl, muteBtn, speedBtn };
  }

  function syncStageViewport() {
    const root = document.documentElement;
    if (!root) return;
    root.style.setProperty('--dsh-stage-width', window.innerWidth + 'px');
    root.style.setProperty('--dsh-stage-height', window.innerHeight + 'px');
  }

  function captureStageLayoutSnapshot() {
    const flexy = document.querySelector('ytd-watch-flexy');
    stageEntrySidebarWidth = flexy ? flexy.style.getPropertyValue('--ytd-watch-flexy-sidebar-width') : null;
    stageEntryViewportWidth = window.innerWidth || 0;
  }

  function restoreStageLayoutSnapshot() {
    const flexy = document.querySelector('ytd-watch-flexy');
    const sidebarVar = '--ytd-watch-flexy-sidebar-width';
    if (
      flexy &&
      stageEntrySidebarWidth !== null &&
      stageEntryViewportWidth &&
      (window.innerWidth || 0) === stageEntryViewportWidth
    ) {
      if (stageEntrySidebarWidth) {
        if (flexy.style.getPropertyValue(sidebarVar) !== stageEntrySidebarWidth) {
          flexy.style.setProperty(sidebarVar, stageEntrySidebarWidth);
        }
      } else if (flexy.style.getPropertyValue(sidebarVar) !== '') {
        flexy.style.removeProperty(sidebarVar);
      }
    }
    stageEntrySidebarWidth = null;
    stageEntryViewportWidth = 0;
  }

  function cancelNativePlayerLayoutSync() {
    if (nativeLayoutSyncRaf) {
      cancelAnimationFrame(nativeLayoutSyncRaf);
      nativeLayoutSyncRaf = 0;
    }
    if (nativeLayoutSyncTimer) {
      clearTimeout(nativeLayoutSyncTimer);
      nativeLayoutSyncTimer = 0;
    }
  }

  function fitNativeControlsWithinPlayer(forceWidth = false) {
    const player = document.querySelector('#movie_player');
    const controls = player && player.querySelector('.ytp-chrome-bottom');
    if (!player || !controls) return;
    const playerRect = player.getBoundingClientRect();
    const controlsRect = controls.getBoundingClientRect();
    if (playerRect.width < 1 || controlsRect.width < 1) return;
    const stageActive = document.documentElement.classList.contains('dsh-stage-active');
    const fullscreen = !!document.fullscreenElement || player.classList.contains('ytp-fullscreen');
    const leftInset = Math.max(
      0,
      Math.min(controlsRect.left - playerRect.left, playerRect.width / 2)
    );
    const desiredWidth = Math.max(0, Math.floor(playerRect.width - leftInset * 2));
    const overflow = Math.max(0, controlsRect.right - playerRect.right) +
      Math.max(0, playerRect.left - controlsRect.left);
    const widthMismatch = (forceWidth || stageActive || fullscreen) &&
      Math.abs(controlsRect.width - desiredWidth) > 1;
    if (overflow <= 1 && !widthMismatch) return;
    if (desiredWidth < 120) return;
    if (Math.abs(controlsRect.width - desiredWidth) > 0.5) {
      controls.style.width = desiredWidth + 'px';
    }
  }

  function nudgeNativePlayerLayout() {
    nativeLayoutSyncPending = false;
    if (document.documentElement.classList.contains('dsh-stage-active')) return;
    const flexy = document.querySelector('ytd-watch-flexy');
    try {
      if (flexy && typeof flexy.onWindowResized_ === 'function') flexy.onWindowResized_();
      if (flexy && typeof flexy.schedulePlayerSizeUpdate_ === 'function') flexy.schedulePlayerSizeUpdate_();
    } catch (e) { /* tolerate YouTube private API changes */ }
    try {
      window.dispatchEvent(new Event('resize'));
    } catch (e) { /* ignore */ }
    fitNativeControlsWithinPlayer(true);
  }

  function scheduleNativePlayerLayoutSync() {
    if (document.documentElement.classList.contains('dsh-stage-active')) {
      nativeLayoutSyncPending = false;
      return;
    }
    cancelNativePlayerLayoutSync();
    nativeLayoutSyncPending = true;
    nativeLayoutSyncRaf = requestAnimationFrame(() => {
      nativeLayoutSyncRaf = requestAnimationFrame(() => {
        nativeLayoutSyncRaf = 0;
        if (nativeLayoutSyncTimer) {
          clearTimeout(nativeLayoutSyncTimer);
          nativeLayoutSyncTimer = 0;
        }
        nudgeNativePlayerLayout();
      });
    });
    nativeLayoutSyncTimer = setTimeout(() => {
      nativeLayoutSyncTimer = 0;
      if (nativeLayoutSyncRaf) {
        cancelAnimationFrame(nativeLayoutSyncRaf);
        nativeLayoutSyncRaf = 0;
      }
      nudgeNativePlayerLayout();
    }, 240);
  }

  function scheduleStageSync() {
    if (mode !== 'legacy') return;
    if (pendingStageSync) return;
    pendingStageSync = true;
    setTimeout(() => {
      pendingStageSync = false;
      syncStageControls();
      syncVideoSlotRect();
    }, 80);
  }

  function syncStageControls() {
    if (!enabled || !translateBtnEl || !translateBtnEl.isConnected) return;
    const beforeParent = translateBtnEl.parentElement;
    const beforePrev = translateBtnEl.previousElementSibling;
    syncTranslateButtonPlacement();
    if (translateBtnEl.parentElement !== beforeParent || translateBtnEl.previousElementSibling !== beforePrev) {
      scheduleStageSync();
    }
  }

  function syncVideoSlotRect() {
    if (!enabled || mode !== 'legacy' || !stageEl) return;
    mountStageInBody();
    syncStageViewport();
    const mp = document.querySelector('#movie_player');
    const slot = (mode === 'legacy') ? legacySlotEl : learnSlotEl;
    if (!mp || !slot) return;
    const r = slot.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return;
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
    const viewportHeight = window.innerHeight || document.documentElement.clientHeight;
    const stageWidth = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dsh-stage-width')) || viewportWidth;
    const stageHeight = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--dsh-stage-height')) || viewportHeight;
    const scaleX = viewportWidth / Math.max(1, stageWidth);
    const scaleY = viewportHeight / Math.max(1, stageHeight);
    const x = Math.round(r.left * scaleX);
    const y = Math.round(r.top * scaleY);
    const w = Math.round(r.width * scaleX);
    const h = Math.round(r.height * scaleY);
    const rectKey = x + ':' + y + ':' + w + ':' + h;
    if (mp === lastSyncedMp && rectKey === lastSlotRectKey && mp.style.width) return;
    lastSyncedMp = mp;
    lastSlotRectKey = rectKey;
    mp.style.left = x + 'px';
    mp.style.top = y + 'px';
    mp.style.width = w + 'px';
    mp.style.height = h + 'px';
    fitNativeControlsWithinPlayer(true);
  }

  function clearPlayerSlotRect() {
    lastSyncedMp = null;
    lastSlotRectKey = '';
    const mp = document.querySelector('#movie_player');
    if (!mp) return;
    mp.style.left = '';
    mp.style.top = '';
    mp.style.width = '';
    mp.style.height = '';
    mp.style.position = '';
  }

  function restorePageLayout() {
    const root = document.documentElement;
    root.style.removeProperty('--dsh-stage-width');
    root.style.removeProperty('--dsh-stage-height');
    clearPlayerSlotRect();
    restoreStageLayoutSnapshot();
  }

  function toggleStageFullscreen() {
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
    } else {
      document.documentElement.requestFullscreen().catch(() => {});
    }
    setTimeout(syncVideoSlotRect, 120);
  }

  function toggleMute() {
    const v = videoEl();
    if (!v) return;
    v.muted = !v.muted;
    refreshControllers();
  }

  function mountStageInBody() {
    if (!stageEl) return;
    const host = document.body || document.documentElement;
    if (host && stageEl.parentElement !== host) host.appendChild(stageEl);
  }

  function ensureStage() {
    if (stageEl) {
      mountStageInBody();
      return;
    }
    stageEl = document.createElement('div');
    stageEl.id = 'dsh-stage';

    /* ---------- 1. 经典模式视图（双栏字幕模式） ---------- */
    legacyViewEl = document.createElement('div');
    legacyViewEl.style.cssText = 'display:none;width:100%;height:100%;';

    const legMain = document.createElement('div');
    legMain.className = 'dsh-legacy-main';
    const legVidWrap = document.createElement('div');
    legVidWrap.className = 'dsh-legacy-video-wrap';
    legacySlotEl = document.createElement('div');
    legacySlotEl.className = 'dsh-video-slot';
    legVidWrap.appendChild(legacySlotEl);

    legacySubAreaEl = document.createElement('div');
    legacySubAreaEl.className = 'dsh-legacy-subarea';
    const legacyCaptionHost = document.createElement('div');
    legacyCaptionHost.className = 'dsh-caption-host';
    legacyCaptionHost.dataset.mode = 'legacy';
    legacySubAreaEl.appendChild(legacyCaptionHost);
    legMain.append(legVidWrap, legacySubAreaEl);

    legacyCtlEl = document.createElement('div');
    legacyCtlEl.className = 'dsh-legacy-controller';
    const legBar = buildTrancyControlBar(legacyCtlEl);
    legacyPlayEl = legBar.playBtn;
    legacyTimeEl = legBar.timeEl;
    legacyIdxEl = legBar.idxEl;
    legacyMuteEl = legBar.muteBtn;
    legacySpeedBtnEl = legBar.speedBtn;
    legMain.appendChild(legacyCtlEl);

    const legAside = document.createElement('div');
    legAside.className = 'dsh-legacy-aside';
    const exitBtn = document.createElement('button');
    exitBtn.className = 'dsh-btn-exit';
    exitBtn.type = 'button';
    exitBtn.appendChild(makeSvg('0 0 24 24', 16, [ICONS.close]));
    const exitTip = document.createElement('span');
    exitTip.className = 'dsh-exit-tip';
    exitTip.textContent = '退出 (ESC)';
    exitBtn.appendChild(exitTip);
    exitBtn.addEventListener('click', (e) => { e.stopPropagation(); applyMode('off'); });

    overlayEl = document.createElement('div');
    overlayEl.id = 'dsh-sub-overlay';
    listEl = document.createElement('div');
    listEl.className = 'dsh-list';
    listEl.addEventListener('scroll', () => {
      if (!enabled || document.hidden) return;
      refreshVisibleTranslations();
      scheduleTranslations();
    }, { passive: true });
    overlayEl.appendChild(listEl);
    legAside.append(exitBtn, overlayEl);
    legacyViewEl.append(legMain, legAside);

    /* ---------- 2. 学习模式视图（沉浸练习风格） ---------- */
    learningViewEl = document.createElement('div');
    learningViewEl.style.cssText = 'display:none;flex-direction:column;width:100%;height:100%;';

    const nav = document.createElement('div');
    nav.className = 'dsh-learn-navbar';
    const navLeft = document.createElement('div');
    navLeft.className = 'dsh-learn-nav-left';
    const backBtn = makeCtlBtn('dsh-learn-back', '0 0 24 24', 20, ICONS.back, '退出学习模式 (ESC)', () => applyMode('off'));
    const navMeta = document.createElement('div');
    navMeta.className = 'dsh-learn-meta';
    learnNavTitleEl = document.createElement('div');
    learnNavTitleEl.className = 'dsh-learn-video-title';
    learnNavChannelEl = document.createElement('div');
    learnNavChannelEl.className = 'dsh-learn-channel';
    navMeta.append(learnNavTitleEl, learnNavChannelEl);
    navLeft.append(backBtn, navMeta);

    const navRight = document.createElement('div');
    navRight.className = 'dsh-learn-nav-right';
    learnNavRightEl = navRight;
    learnEngineEl = document.createElement('button');
    learnEngineEl.type = 'button';
    learnEngineEl.className = 'dsh-nav-pill';
    learnEngineEl.setAttribute('aria-haspopup', 'menu');
    learnEngineEl.setAttribute('aria-expanded', 'false');
    const engineDotEl = document.createElement('span');
    engineDotEl.className = 'dsh-nav-pill-dot';
    engineDotEl.setAttribute('aria-hidden', 'true');
    learnEngineProviderEl = document.createElement('span');
    learnEngineProviderEl.className = 'dsh-nav-pill-provider';
    const engineSepEl = document.createElement('span');
    engineSepEl.className = 'dsh-nav-pill-sep';
    engineSepEl.setAttribute('aria-hidden', 'true');
    learnEngineLangEl = document.createElement('span');
    learnEngineLangEl.className = 'dsh-nav-pill-lang';
    const engineChevronEl = document.createElement('span');
    engineChevronEl.className = 'dsh-nav-pill-chevron';
    engineChevronEl.setAttribute('aria-hidden', 'true');
    engineChevronEl.appendChild(makeSvg('0 0 24 24', 14, [ICONS.chevronDown]));
    learnEngineEl.append(engineDotEl, learnEngineProviderEl, engineSepEl, learnEngineLangEl, engineChevronEl);
    learnEngineEl.addEventListener('click', (e) => {
      e.stopPropagation();
      const isOpen = engineMenuEl && engineMenuEl.style.display !== 'none' && learnEngineEl.classList.contains('is-open');
      if (isOpen) {
        hideEngineMenu();
        return;
      }
      showEngineMenu(learnEngineEl);
    });
    const navFs = makeCtlBtn('dsh-nav-icon-btn', '0 0 24 24', 18, ICONS.fullscreen, '全屏', toggleStageFullscreen);
    const navSide = makeCtlBtn('dsh-nav-icon-btn', '0 0 24 24', 18, ICONS.sidebar, '收起/展开字幕栏', () => {
      if (learnSidebarEl) {
        learnSidebarEl.classList.toggle('collapsed');
        setTimeout(syncVideoSlotRect, 30);
      }
    });
    navRight.append(learnEngineEl, navFs, navSide);
    nav.append(navLeft, navRight);

    const content = document.createElement('div');
    content.className = 'dsh-learn-content';

    const learnMain = document.createElement('div');
    learnMain.className = 'dsh-learn-main';
    learnAuraEl = document.createElement('div');
    learnAuraEl.className = 'dsh-learn-bg-aura';
    const learnVidWrap = document.createElement('div');
    learnVidWrap.className = 'dsh-learn-video-wrap';
    learnVidStage = document.createElement('div');
    learnVidStage.className = 'dsh-learn-video-stage';
    learnSlotEl = document.createElement('div');
    learnSlotEl.className = 'dsh-video-slot';
    learnVidStage.appendChild(learnSlotEl);
    learnVidWrap.appendChild(learnVidStage);
    learnSubAreaEl = document.createElement('div');
    learnSubAreaEl.className = 'dsh-learn-subarea';
    const learnCaptionHost = document.createElement('div');
    learnCaptionHost.className = 'dsh-caption-host';
    learnCaptionHost.dataset.mode = 'learning';
    learnSubAreaEl.appendChild(learnCaptionHost);

    learnCtlEl = document.createElement('div');
    learnCtlEl.id = 'dsh-learn-controller';
    const lrnBar = buildTrancyControlBar(learnCtlEl);
    learnPlayEl = lrnBar.playBtn;
    learnTimeEl = lrnBar.timeEl;
    learnIdxEl = lrnBar.idxEl;
    learnMuteEl = lrnBar.muteBtn;
    learnSpeedBtnEl = lrnBar.speedBtn;
    learnMain.append(learnAuraEl, learnVidWrap, learnSubAreaEl, learnCtlEl);

    learnSidebarEl = document.createElement('div');
    learnSidebarEl.className = 'dsh-learn-sidebar';
    const tabs = document.createElement('div');
    tabs.className = 'dsh-learn-tabs';
    const tab = document.createElement('div');
    tab.className = 'dsh-learn-tab';
    const tabText = document.createElement('span');
    tabText.textContent = '字幕';
    learnTabCountEl = document.createElement('span');
    learnTabCountEl.className = 'dsh-learn-tab-count';
    learnTabCountEl.textContent = '0';
    tab.append(tabText, learnTabCountEl);
    tabs.appendChild(tab);
    learnListEl = document.createElement('div');
    learnListEl.className = 'dsh-learn-list';
    learnListEl.addEventListener('scroll', () => {
      if (!enabled || document.hidden) return;
      refreshVisibleTranslations();
      scheduleTranslations();
    }, { passive: true });
    learnSidebarEl.append(tabs, learnListEl);

    content.append(learnMain, learnSidebarEl);
    learningViewEl.append(nav, content);

    stageEl.append(legacyViewEl, learningViewEl);
    ensureSpeedPanel();
    mountStageInBody();

    if (typeof ResizeObserver !== 'undefined') {
      slotResizeObs = new ResizeObserver(() => syncVideoSlotRect());
      slotResizeObs.observe(legacySlotEl);
      slotResizeObs.observe(learnSlotEl);
      slotResizeObs.observe(legVidWrap);
      slotResizeObs.observe(learnVidStage);
    }
    window.addEventListener('resize', syncVideoSlotRect);
    refreshControllers();
  }

  function observeOverlayCaptionLayout(mp, chromeBottom) {
    if (typeof ResizeObserver === 'undefined' || !mp) return;
    if (overlayOffsetObs && overlayOffsetTarget === mp && overlayOffsetChrome === chromeBottom) return;
    if (overlayOffsetObs) overlayOffsetObs.disconnect();
    overlayOffsetObs = new ResizeObserver(scheduleOverlayCaptionOffsetSync);
    overlayOffsetTarget = mp;
    overlayOffsetChrome = chromeBottom || null;
    overlayOffsetObs.observe(mp);
    if (chromeBottom) overlayOffsetObs.observe(chromeBottom);
  }

  function scheduleOverlayCaptionOffsetSync() {
    if (mode !== 'learning' || overlayOffsetRaf) return;
    overlayOffsetRaf = requestAnimationFrame(() => {
      overlayOffsetRaf = 0;
      syncOverlayCaptionOffset();
    });
  }

  function syncOverlayCaptionOffset() {
    if (!bottomEl || !bottomEl.classList || !bottomEl.classList.contains('video-overlay')) return;
    const mp = document.querySelector('#movie_player');
    const chromeBottom = mp && mp.querySelector('.ytp-chrome-bottom');
    observeOverlayCaptionLayout(mp, chromeBottom);
    const h = chromeBottom ? chromeBottom.getBoundingClientRect().height : 0;
    const val = h > 0 ? (Math.round(h + 12) + 'px') : '68px';
    if (val !== lastOverlayControlsBottom) {
      lastOverlayControlsBottom = val;
      bottomEl.style.setProperty('--dsh-cap-controls-bottom', val);
    }
  }

  function ensureBottom() {
    if (!bottomEl) {
      bottomEl = document.createElement('div');
      bottomEl.id = 'dsh-bottom-captions';
      bottomEl.className = 'is-empty';
      const box = document.createElement('div');
      box.className = 'dsh-cap-box';
      bottomOrigEl = document.createElement('div');
      bottomOrigEl.className = 'dsh-cap-original';
      bottomTransEl = document.createElement('div');
      bottomTransEl.className = 'dsh-cap-translation';
      box.append(bottomOrigEl, bottomTransEl);
      bottomEl.appendChild(box);
    }
    if (mode === 'learning') {
      const mp = document.querySelector('#movie_player');
      captionHostEl = mp || null;
      if (mp && bottomEl.parentElement !== mp) {
        mp.appendChild(bottomEl);
      }
      bottomEl.classList.add('video-overlay');
      observeOverlayCaptionLayout(mp, mp && mp.querySelector('.ytp-chrome-bottom'));
      syncOverlayCaptionOffset();
      applyBottomStyles();
      return;
    }
    ensureStage();
    const targetHost = document.querySelector('.dsh-caption-host[data-mode="legacy"]') || captionHostEl || legacySubAreaEl;
    captionHostEl = targetHost;
    if (targetHost && bottomEl.parentElement !== targetHost) {
      targetHost.appendChild(bottomEl);
    }
    bottomEl.classList.remove('video-overlay');
    bottomEl.style.removeProperty('--dsh-cap-controls-bottom');
    lastOverlayControlsBottom = '';
    applyBottomStyles();
  }

  function ensureSpeedPanel() {
    if (speedPanelEl) return;
    speedPanelEl = document.createElement('div');
    speedPanelEl.className = 'dsh-speed-panel';
    speedPanelEl.style.display = 'none';

    const head = document.createElement('div');
    head.className = 'dsh-speed-header';
    const st = document.createElement('div');
    st.className = 'dsh-speed-title';
    st.textContent = '播放速度';
    speedValueEl = document.createElement('div');
    speedValueEl.className = 'dsh-speed-value';
    head.append(st, speedValueEl);

    const range = document.createElement('div');
    range.className = 'dsh-speed-range';
    const minus = document.createElement('button');
    minus.className = 'dsh-speed-icon-btn';
    minus.textContent = '−';
    minus.addEventListener('click', (e) => { e.stopPropagation(); changeRate(-0.05); });
    speedSliderEl = document.createElement('input');
    speedSliderEl.className = 'dsh-speed-slider';
    speedSliderEl.type = 'range';
    speedSliderEl.min = '0.5';
    speedSliderEl.max = '3';
    speedSliderEl.step = '0.05';
    speedSliderEl.value = '1';
    speedSliderEl.addEventListener('input', () => setLearnRate(parseFloat(speedSliderEl.value)));
    const plus = document.createElement('button');
    plus.className = 'dsh-speed-icon-btn';
    plus.textContent = '+';
    plus.addEventListener('click', (e) => { e.stopPropagation(); changeRate(0.05); });
    range.append(minus, speedSliderEl, plus);

    const presets = document.createElement('div');
    presets.className = 'dsh-speed-presets';
    [['0.5x', 0.5], ['0.75x', 0.75], ['0.9x', 0.9], ['正常', 1], ['1.1x', 1.1], ['1.25x', 1.25], ['1.5x', 1.5], ['2.0x', 2]].forEach(([label, val]) => {
      const b = document.createElement('button');
      b.className = 'dsh-speed-preset';
      b.textContent = label;
      b.dataset.rate = String(val);
      b.addEventListener('click', (e) => { e.stopPropagation(); setLearnRate(val); });
      presets.appendChild(b);
    });

    speedPanelEl.append(head, range, presets);
    stageEl.appendChild(speedPanelEl);
  }

  function clampDisplayNumber(val, min, max, fallback) {
    if (typeof clampNumber === 'function') return clampNumber(val, min, max, fallback);
    const num = Number(val);
    return Number.isFinite(num) ? Math.min(max, Math.max(min, num)) : fallback;
  }

  function normalizeDisplayColor(val, fallback) {
    const re = (typeof HEX_COLOR_RE !== 'undefined' && HEX_COLOR_RE instanceof RegExp)
      ? HEX_COLOR_RE
      : /^#[0-9a-f]{6}$/i;
    return typeof val === 'string' && re.test(val) ? val : fallback;
  }

  function applyDisplayCssVars(el, s) {
    if (!el || !el.style) return;
    const base = s || DEFAULTS;
    const fontSize = Math.round(clampDisplayNumber(base.fontSize, 14, 36, DEFAULTS.fontSize));
    const origColor = normalizeDisplayColor(base.originalColor, DEFAULTS.originalColor);
    const transColor = normalizeDisplayColor(base.translationColor, DEFAULTS.translationColor);
    const bgOpacity = clampDisplayNumber(base.backgroundOpacity, 0, 1, DEFAULTS.backgroundOpacity);
    const bottomOffset = Math.round(clampDisplayNumber(base.bottomOffset, 0, 200, DEFAULTS.bottomOffset));
    el.style.setProperty('--dsh-font-size', fontSize + 'px');
    el.style.setProperty('--dsh-orig-color', origColor);
    el.style.setProperty('--dsh-trans-color', transColor);
    el.style.setProperty('--dsh-cap-bg', `rgba(12, 12, 14, ${bgOpacity})`);
    el.style.setProperty('--dsh-bottom-offset', bottomOffset + 'px');
    if (el.classList) {
      el.classList.toggle('no-bg', bgOpacity <= 0.01);
    }
  }

  function syncListVisibility() {
    if (mode === 'learning' || !itemEls || !itemEls.length) return;
    const showOrig = settings.showOriginal !== false;
    const showTrans = settings.showTranslation !== false;
    let missingNode = false;
    for (let i = 0; i < itemEls.length; i++) {
      const item = itemEls[i];
      if (!item || typeof item.querySelector !== 'function') continue;
      const origEl = item.querySelector('.dsh-original');
      const transEl = item.querySelector('.dsh-translation');
      if (showOrig && !origEl) { missingNode = true; break; }
      if (showTrans && !transEl) { missingNode = true; break; }
      if (origEl) origEl.style.display = showOrig ? '' : 'none';
      if (transEl) transEl.style.display = showTrans ? '' : 'none';
    }
    if (missingNode) {
      buildList();
    }
  }

  function syncBottomVisibilityOnly() {
    if (!bottomEl) return;
    const cfg = settings || DEFAULTS;
    const showOrigPref = cfg.showOriginal !== false;
    const showTransPref = cfg.showTranslation !== false;
    if (bottomOrigEl) bottomOrigEl.style.display = showOrigPref ? '' : 'none';
    if (bottomTransEl) bottomTransEl.style.display = showTransPref ? '' : 'none';
    const idx = currentSentenceIndex();
    const s = idx >= 0 ? sentences[idx] : null;
    if (s) {
      const hasOrig = showOrigPref && !!String(s.text || '').trim();
      const hasTrans = showTransPref && (transCache.has(s.key) || translating.has(s.key));
      if (bottomEl.classList) bottomEl.classList.toggle('is-empty', !hasOrig && !hasTrans);
    }
  }

  function applyBottomStyles() {
    if (!bottomEl) return;
    const s = settings || DEFAULTS;
    bottomEl.classList.remove('learning');
    applyDisplayCssVars(bottomEl, s);
    if (bottomOrigEl && bottomOrigEl.style) {
      const origColor = normalizeDisplayColor(s.originalColor, DEFAULTS.originalColor);
      const defaultOrig = String(DEFAULTS.originalColor || '#e8e8e8').toLowerCase();
      if (origColor.toLowerCase() !== defaultOrig) {
        bottomOrigEl.style.setProperty('--dsh-cap-base', origColor);
      } else {
        bottomOrigEl.style.removeProperty('--dsh-cap-base');
      }
    }
    refreshControllers();
  }

  function setBtnIcon(btn, path, size) {
    if (!btn) return;
    const key = size + ':' + path;
    if (btn.dataset.iconKey === key) return;
    btn.dataset.iconKey = key;
    const old = btn.querySelector('svg');
    const next = makeSvg('0 0 24 24', size, [path]);
    if (old) btn.replaceChild(next, old);
    else btn.appendChild(next);
  }

  function refreshStageMeta() {
    if (!stageEl) return;
    const meta = getVideoMeta();
    if (learnNavTitleEl) learnNavTitleEl.textContent = meta.title;
    if (learnNavChannelEl) learnNavChannelEl.textContent = meta.channel;
    if (learnAuraEl && meta.thumb) learnAuraEl.style.backgroundImage = 'url("' + meta.thumb + '")';
    if (learnEngineEl) {
      const s = settings || DEFAULTS;
      const pLabel = (PROVIDERS[s.provider] && PROVIDERS[s.provider].label) || s.provider || '翻译';
      const cleanProvider = pLabel.replace(/（.*）/, '');
      const targetLang = s.targetLang || '简体中文';
      if (learnEngineProviderEl && learnEngineLangEl) {
        learnEngineProviderEl.textContent = cleanProvider;
        learnEngineLangEl.textContent = targetLang;
      } else {
        learnEngineEl.textContent = cleanProvider + ' · ' + targetLang;
      }
      learnEngineEl.title = '切换翻译接口（当前：' + cleanProvider + ' → ' + targetLang + '）';
    }
    refreshEngineMenu();
    if (learnTabCountEl) learnTabCountEl.textContent = String(sentences.length);
  }

  function refreshControllers() {
    const v = videoEl();
    const playing = !!(v && !v.paused);
    document.documentElement.classList.toggle('dsh-video-paused', !!v && v.paused);
    const cur = v && isFinite(v.currentTime) ? v.currentTime : 0;
    const dur = v && isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
    const rateLabel = (Math.round(learnRate * 100) / 100) + 'x';
    const timeText = formatTime(cur) + ' / ' + formatTime(dur);
    const muteIcon = (v && v.muted) ? ICONS.volumeOff : ICONS.volumeOn;

    if (legacyPlayEl) setBtnIcon(legacyPlayEl, playing ? ICONS.pause : ICONS.play, 20);
    if (learnPlayEl) setBtnIcon(learnPlayEl, playing ? ICONS.pause : ICONS.play, 20);
    if (legacyMuteEl) setBtnIcon(legacyMuteEl, muteIcon, 18);
    if (learnMuteEl) setBtnIcon(learnMuteEl, muteIcon, 18);

    if (legacyTimeEl) legacyTimeEl.textContent = timeText;
    if (learnTimeEl) learnTimeEl.textContent = timeText;

    if (legacySpeedBtnEl) legacySpeedBtnEl.textContent = rateLabel;
    if (learnSpeedBtnEl) learnSpeedBtnEl.textContent = rateLabel;
    if (speedValueEl) speedValueEl.textContent = rateLabel;
    if (speedSliderEl) speedSliderEl.value = String(Math.round(learnRate * 100) / 100);
    if (speedPanelEl) {
      speedPanelEl.querySelectorAll('.dsh-speed-preset').forEach((b) => {
        b.classList.toggle('active', Math.abs(parseFloat(b.dataset.rate) - learnRate) < 0.001);
      });
    }
  }

  function rewindVideo(seconds) {
    const v = videoEl();
    if (!v || !isFinite(v.currentTime)) return;
    autoPausedKey = null;
    lastPlayIdx = -1;
    v.currentTime = Math.max(0, v.currentTime - seconds);
    refreshControllers();
  }

  function changeFontSize(delta) {
    settings = Object.assign({}, settings || DEFAULTS);
    settings.fontSize = Math.max(14, Math.min(36, (settings.fontSize || 21) + delta));
    saveSettings({ fontSize: settings.fontSize });
    applyBottomStyles();
    if (stageEl) applyStyles();
    if (typeof syncDisplayMenuFromSettings === 'function') syncDisplayMenuFromSettings();
    if (typeof refreshModeMenuDisplay === 'function') refreshModeMenuDisplay();
  }

  function changeRate(delta) {
    setLearnRate(learnRate + delta);
  }

  function setLearnRate(r) {
    r = Math.max(0.5, Math.min(3, Math.round(r * 100) / 100));
    learnRate = r;
    const v = videoEl();
    if (v) v.playbackRate = r;
    refreshControllers();
  }

  function toggleSpeedPanel() {
    if (!speedPanelEl) return;
    const open = speedPanelEl.style.display !== 'none';
    speedPanelEl.style.display = open ? 'none' : 'block';
  }

  function resetWordHighlightState() {
    lastWordIdx = -1;
    lastWordRate = 1;
    lastWordPaused = false;
    lastWordSyncTime = -1;
    lastWordSyncPerf = 0;
  }

  function splitCaptionTokens(text) {
    const raw = String(text || '').trim();
    if (!raw) return { tokens: [], joiner: '' };
    const hasCjk = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(raw);
    const wsParts = raw.split(/\s+/).filter(Boolean);
    if (!hasCjk || wsParts.length >= 4) {
      return { tokens: wsParts, joiner: ' ' };
    }
    const tokens = [];
    const re = /[A-Za-z0-9]+(?:['’.-][A-Za-z0-9]+)*|[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]|[.,!?;:，。！？；：、…"'“”‘’()（）[\]【】—–-]/g;
    let match;
    while ((match = re.exec(raw)) !== null) {
      const part = match[0];
      if (tokens.length && /^[.,!?;:，。！？；：、…”’）\]】]$/.test(part)) {
        tokens[tokens.length - 1] += part;
      } else {
        tokens.push(part);
      }
    }
    if (!tokens.length) return { tokens: [raw], joiner: '' };
    const rebuilt = tokens.join('');
    if (rebuilt.replace(/\s+/g, '') !== raw.replace(/\s+/g, '')) {
      return { tokens: wsParts, joiner: ' ' };
    }
    return { tokens, joiner: '' };
  }

  function normalizeWordTimings(rawWords, tokens, sentenceStart, sentenceEnd) {
    const safeStart = Number.isFinite(sentenceStart) ? sentenceStart : 0;
    const safeEnd = Number.isFinite(sentenceEnd) && sentenceEnd > safeStart ? sentenceEnd : safeStart + Math.max(0.2, tokens.length * 0.25);
    const useRaw = Array.isArray(rawWords) && rawWords.length === tokens.length &&
      rawWords.every((w) => w && Number.isFinite(w.start) && Number.isFinite(w.end));
    if (useRaw) {
      const out = rawWords.map((w, idx) => {
        const prevStart = idx > 0 ? Math.max(safeStart, rawWords[idx - 1].start) : safeStart;
        const start = Math.max(prevStart, Math.min(safeEnd, w.start));
        const nextStart = idx + 1 < rawWords.length ? rawWords[idx + 1].start : safeEnd;
        const rawEnd = w.end > start ? w.end : nextStart;
        const clampedEnd = Math.min(safeEnd, nextStart > start ? Math.min(rawEnd, nextStart) : rawEnd);
        return {
          start,
          end: clampedEnd > start ? clampedEnd : Math.min(safeEnd, start + 0.04)
        };
      });
      for (let i = 0; i < out.length; i++) {
        if (i + 1 < out.length && out[i].end > out[i + 1].start && out[i + 1].start > out[i].start) {
          out[i].end = out[i + 1].start;
        }
        if (out[i].end <= out[i].start) {
          out[i].end = out[i].start + 0.04;
        }
      }
      return out;
    }
    const totalDur = Math.max(0.08, safeEnd - safeStart);
    const weights = tokens.map((tok) => {
      const stripped = tok.replace(/[.,!?;:，。！？；：、…"'“”‘’()（）[\]【】—–-]/g, '');
      return Math.max(0.8, stripped.length || 0.4);
    });
    const weightSum = weights.reduce((sum, val) => sum + val, 0) || tokens.length || 1;
    let cursor = safeStart;
    return tokens.map((_, idx) => {
      const span = totalDur * weights[idx] / weightSum;
      const start = cursor;
      const end = idx === tokens.length - 1 ? Math.max(start + 0.04, safeEnd) : start + Math.max(0.04, span);
      cursor = end;
      return { start, end };
    });
  }

  function buildWords(s) {
    wordEls = [];
    wordTimes = [];
    resetWordHighlightState();
    while (bottomOrigEl.firstChild) bottomOrigEl.removeChild(bottomOrigEl.firstChild);
    const { tokens, joiner } = splitCaptionTokens(s.text);
    if (!tokens.length) {
      bottomOrigEl.textContent = s.text;
      return;
    }
    const timings = normalizeWordTimings(s.words, tokens, s.start, s.end);
    const punctRe = /^[.,!?;:，。！？；：、…"'“”‘’()（）[\]【】—–-]+$/;
    for (let i = 0; i < tokens.length; i++) {
      const span = document.createElement('span');
      span.className = 'dsh-word';
      if (punctRe.test(tokens[i])) span.classList.add('is-punct');
      span.dataset.follow = tokens[i];
      const token = document.createElement('span');
      token.className = 'dsh-token';
      token.textContent = tokens[i];
      span.appendChild(token);
      bottomOrigEl.appendChild(span);
      wordEls.push(span);
      wordTimes.push(timings[i]);
      if (joiner && i < tokens.length - 1) bottomOrigEl.appendChild(document.createTextNode(joiner));
    }
  }

  function updateBottom(idx) {
    if (!bottomEl || !sentences[idx]) return;
    const s = sentences[idx];
    const cfg = settings || DEFAULTS;
    if (bottomOrigEl) {
      bottomOrigEl.style.display = cfg.showOriginal === false ? 'none' : '';
      buildWords(s);
    }
    if (bottomTransEl) {
      bottomTransEl.style.display = cfg.showTranslation === false ? 'none' : '';
      if (transCache.has(s.key)) { bottomTransEl.textContent = transCache.get(s.key); bottomTransEl.classList.remove('pending'); }
      else if (translating.has(s.key)) { bottomTransEl.textContent = '⏳ 翻译中…'; bottomTransEl.classList.add('pending'); }
      else { bottomTransEl.textContent = ''; bottomTransEl.classList.add('pending'); }
    }
    const showOriginal = cfg.showOriginal !== false && !!String(s.text || '').trim();
    const showTranslation = cfg.showTranslation !== false && (transCache.has(s.key) || translating.has(s.key));
    if (bottomEl.classList) bottomEl.classList.toggle('is-empty', !showOriginal && !showTranslation);
    if (legacyIdxEl) legacyIdxEl.textContent = (idx + 1) + ' / ' + sentences.length;
    if (learnIdxEl) learnIdxEl.textContent = (idx + 1) + ' / ' + sentences.length;
    lastRenderKey = s.key;
    refreshControllers();
  }

  function currentSentenceIndex() {
    const v = videoEl();
    if (!v || !sentences.length) return -1;
    return findActive(v.currentTime);
  }

  function seekLearn(dir) {
    const idx = currentSentenceIndex();
    const base = idx < 0 ? 0 : idx;
    const target = base + dir;
    if (target < 0 || target >= sentences.length) return;
    const v = videoEl();
    if (v) {
      autoPausedKey = null;
      lastPlayIdx = target;
      lastPlayTime = sentences[target].start;
      if (repeatOn) repeatIdx = target;
      v.currentTime = sentences[target].start;
      if (v.paused) v.play().catch(() => {});
    }
  }

  function replayLearn() {
    const idx = currentSentenceIndex();
    if (idx < 0) return;
    const v = videoEl();
    if (v) {
      autoPausedKey = null;
      lastPlayIdx = idx;
      lastPlayTime = sentences[idx].start;
      v.currentTime = sentences[idx].start;
      if (v.paused) v.play().catch(() => {});
    }
  }

  function togglePlay() {
    const v = videoEl();
    if (!v) return;
    if (v.paused) {
      if (autoPause && sentences.length) {
        const idx = findActive(v.currentTime);
        if (idx >= 0 && sentences[idx] && v.currentTime >= sentences[idx].end - 0.25) {
          autoPausedKey = sentences[idx].key;
        }
      }
      v.play().catch(() => {});
    } else {
      v.pause();
    }
    setTimeout(refreshControllers, 60);
  }

  /* ---------------- 初始化 ---------------- */
  let bridgeReadyResolve = null;
  const bridgeReady = new Promise((r) => { bridgeReadyResolve = r; });
  // 监听 bridge 就绪事件（bridge 注入后主动 postMessage）
  window.addEventListener('message', (ev) => {
    if (ev.source !== window) return;
    if (ev.data && ev.data.__dshYTBridgeReady) bridgeReadyResolve();
  });

  (async function boot() {
    settings = await getPublicSettings();
    mode = settings.mode || 'off';
    enabled = mode !== 'off' && settings.enabled !== false;
    restorePageLayout();
    if (!isVideoPage()) {
      hideVideoChrome();
    } else {
      ensureBottom();
      if (enabled) setStageMode(mode);
    }
    hookBridge();
    wireMessages();
    scheduleMount();
    // 点击按钮/菜单以外区域时收起模式菜单
    document.addEventListener('click', (e) => {
      if (modeMenuEl && modeMenuEl.style.display !== 'none' &&
          (!translateBtnEl || !translateBtnEl.contains(e.target)) &&
          (!stageModeBtnEl || !stageModeBtnEl.contains(e.target)) &&
          !modeMenuEl.contains(e.target)) {
        hideModeMenu();
      }
      if (displayMenuEl && displayMenuEl.style.display !== 'none' &&
          (!translateBtnEl || !translateBtnEl.contains(e.target)) &&
          (!stageModeBtnEl || !stageModeBtnEl.contains(e.target)) &&
          !displayMenuEl.contains(e.target)) {
        hideDisplayMenu();
      }
      if (engineMenuEl && engineMenuEl.style.display !== 'none' &&
          (!learnEngineEl || !learnEngineEl.contains(e.target)) &&
          !engineMenuEl.contains(e.target)) {
        hideEngineMenu();
      }
      if (speedPanelEl && speedPanelEl.style.display !== 'none' &&
          !speedPanelEl.contains(e.target) &&
          (!legacySpeedBtnEl || !legacySpeedBtnEl.contains(e.target)) &&
          (!learnSpeedBtnEl || !learnSpeedBtnEl.contains(e.target))) {
        speedPanelEl.style.display = 'none';
      }
    });
    window.addEventListener('scroll', () => {
      if (modeMenuEl && modeMenuEl.style.display !== 'none') {
        hideModeMenu();
      }
      if (displayMenuEl && displayMenuEl.style.display !== 'none') {
        hideDisplayMenu();
      }
      if (engineMenuEl && engineMenuEl.style.display !== 'none') {
        hideEngineMenu();
      }
    }, { passive: true });
    window.addEventListener('resize', scheduleOverlayCaptionOffsetSync, { passive: true });
    document.addEventListener('fullscreenchange', scheduleOverlayCaptionOffsetSync);
    // 键盘快捷键（经典模式 & 学习模式通用）
    window.addEventListener('keydown', (e) => {
      if (keyPromptEl && keyPromptEl.classList.contains('is-open')) {
        if (e.key === 'Escape') {
          e.preventDefault();
          e.stopPropagation();
          e.stopImmediatePropagation();
          hideKeyPromptModal();
        }
        return;
      }
      if (displayMenuEl && displayMenuEl.style.display !== 'none' && e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation();
        hideDisplayMenu();
        return;
      }
      if (!enabled || mode === 'off') return;
      const el = e.target;
      const tag = (el && el.tagName) || '';
      if (/^(INPUT|TEXTAREA|SELECT|BUTTON|A)$/.test(tag) || (el && (el.isContentEditable || (el.closest && el.closest('[role="button"],[role="menu"],[role="menuitem"],[role="dialog"]'))))) return;
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const k = e.key;
      const consume = () => { e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation(); };
      if (k === 'Escape' && !document.fullscreenElement) { consume(); applyMode('off'); }
      else if (k === '=' || k === '+') { consume(); changeFontSize(1); }
      else if (k === '-' || k === '_') { consume(); changeFontSize(-1); }
      else if (mode === 'legacy') {
        if (k === 'm' || k === 'M') { consume(); applyMode('learning'); }
        else if (k === 'ArrowLeft') { consume(); seekLearn(-1); }
        else if (k === 'ArrowRight') { consume(); seekLearn(1); }
        else if (k === 'p' || k === 'P') { consume(); rewindVideo(2); }
        else if (k === ' ' || k === 'k' || k === 'K') { consume(); togglePlay(); }
        else if (k === 'e' || k === 'E') { consume(); changeRate(0.05); }
        else if (k === 'w' || k === 'W') { consume(); changeRate(-0.05); }
        else if (k === 'ArrowUp') { consume(); const v = videoEl(); if (v) v.volume = Math.min(1, v.volume + 0.05); }
        else if (k === 'ArrowDown') { consume(); const v = videoEl(); if (v) v.volume = Math.max(0, v.volume - 0.05); }
      }
    }, true);
    // 等 bridge 就绪（最多 3s）再开始取字幕，避免 nudge 时 bridge 还没装好
    const t = setTimeout(() => bridgeReadyResolve(), 3000);
    await bridgeReady;
    clearTimeout(t);
    checkVideo(true);
  })();

  function applySettingsUpdate(rawSettings) {
    const prevSettings = settings;
    const prevSig = prevSettings ? `${prevSettings.sourceLang || 'auto'}|${prevSettings.targetLang}|${prevSettings.provider}|${prevSettings.model}|${prevSettings.promptCacheTag || ''}` : '';
    const prevMode = prevSettings ? (prevSettings.mode || 'off') : '';
    const prevEnabled = prevSettings ? (prevMode !== 'off' && prevSettings.enabled !== false) : false;
    const safe = toPublicSettings(rawSettings || prevSettings || {});
    settings = safe;
    const nextSig = `${safe.sourceLang || 'auto'}|${safe.targetLang}|${safe.provider}|${safe.model}|${safe.promptCacheTag || ''}`;
    const nextMode = safe.mode || 'off';
    const nextEnabled = nextMode !== 'off' && safe.enabled !== false;
    const langOrSourceChanged = prevSig && prevSig !== nextSig;
    const displayOnlyChanged = Boolean(prevSettings) && !langOrSourceChanged &&
      prevMode === nextMode && prevEnabled === nextEnabled;
    if (displayOnlyChanged) {
      const showOrigChanged = prevSettings.showOriginal !== safe.showOriginal;
      const showTransChanged = prevSettings.showTranslation !== safe.showTranslation;
      mode = nextMode;
      enabled = nextEnabled;
      applyBottomStyles();
      if (stageEl) applyStyles();
      if (enabled && sentences.length) {
        if (showOrigChanged || showTransChanged) {
          syncListVisibility();
          syncBottomVisibilityOnly();
        }
      }
      if (typeof syncDisplayMenuFromSettings === 'function') syncDisplayMenuFromSettings();
      if (typeof refreshModeMenuDisplay === 'function') refreshModeMenuDisplay();
      return;
    }
    if (langOrSourceChanged) {
      translationGen += 1;
      transCache.clear();
      failedKeys.clear();
      retryMeta.clear();
      cooldownUntil = 0;
      if (currentVideoId && sentences.length) {
        const prefix = cachePrefix(currentVideoId);
        for (let i = 0; i < sentences.length; i++) {
          sentences[i].key = prefix + i + ':' + hashText(sentences[i].text);
        }
      }
      if (currentVideoId) loadCacheFor(currentVideoId);
    }
    mode = nextMode;
    enabled = nextEnabled;
    failedKeys.clear();
    retryMeta.clear();
    cooldownUntil = 0;
    if (enabled) {
      if (isVideoPage()) {
        ensureBottom();
        if (!sentences.length) acquireAndLoad();
        else if (langOrSourceChanged && prevSig.split('|')[0] !== nextSig.split('|')[0]) {
          // 源语言切换时重新获取对应字幕轨道
          cues = [];
          sentences = [];
          acquireAndLoad();
        }
      }
    }
    applyBottomStyles();
    if (enabled) {
      safeStart();
      if (sentences.length) {
        buildList();
        lastRenderKey = null;
        lastActiveKey = null;
        const curIdx = Math.max(0, currentSentenceIndex());
        updateBottom(curIdx);
        if (mode === 'learning') lastActiveKey = sentences[curIdx].key;
        else highlightActive(curIdx);
      }
    } else {
      stop();
    }
    refreshStageMeta();
    refreshTranslateButton();
    if (typeof syncDisplayMenuFromSettings === 'function') syncDisplayMenuFromSettings();
  }

  function wireMessages() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.settings || !changes.settings.newValue) return;
      if (Date.now() - lastLocalDisplayMenuEditAt < 400) return;
      try {
        applySettingsUpdate(changes.settings.newValue);
      } catch (e) { /* ignore */ }
    });

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      try {
        if (msg && msg.type === 'TOGGLE') {
          enabled = !!msg.enabled;
          if (enabled) {
            if (mode === 'off') {
              mode = (settings && settings.mode && settings.mode !== 'off') ? settings.mode : 'legacy';
              saveSettings({ enabled: true, mode });
            }
            if (!sentences.length) acquireAndLoad();
            safeStart();
          } else {
            stop();
          }
          sendResponse({ ok: true, enabled });
        } else if (msg && msg.type === 'TOGGLE_REQUEST') {
          enabled = !enabled;
          if (enabled && mode === 'off') mode = 'legacy';
          saveSettings({ enabled, mode: enabled ? mode : 'off' });
          if (enabled) {
            if (!sentences.length) acquireAndLoad();
            safeStart();
          } else {
            stop();
          }
          sendResponse({ ok: true, enabled });
        } else if (msg && msg.type === 'SETTINGS_UPDATED') {
          applySettingsUpdate(Object.assign({}, settings || {}, msg.settings || {}));
          sendResponse({ ok: true });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String(e) });
      }
      return false;
    });
  }

  /* ---------------- 右侧面板 DOM ---------------- */
  function ensureOverlay() {
    ensureStage();
  }

  function applyStyles() {
    if (!stageEl) return;
    const s = settings || DEFAULTS;
    applyDisplayCssVars(stageEl, s);
    updatePanelTitle();
  }

  function isModeLayoutActive(targetMode) {
    const root = document.documentElement;
    if (!root || targetMode === 'off') return false;
    if (targetMode === 'legacy') {
      return root.classList.contains('dsh-stage-active') &&
        root.classList.contains('dsh-legacy-mode') &&
        !!stageEl &&
        stageEl.style.display === 'flex';
    }
    return root.classList.contains('dsh-learning-mode') &&
      !root.classList.contains('dsh-stage-active') &&
      (!stageEl || stageEl.style.display === 'none');
  }

  function setStageMode(targetMode) {
    const root = document.documentElement;
    if (!root) return;
    if (!isVideoPage()) {
      hideVideoChrome();
      return;
    }
    const shouldResyncNativeLayout = nativeLayoutSyncPending;
    cancelNativePlayerLayoutSync();
    const wasStageActive = root.classList.contains('dsh-stage-active');
    clearPlayerSlotRect();
    const stageActive = targetMode === 'legacy';
    if (stageActive && !wasStageActive) captureStageLayoutSnapshot();
    if (stageActive) {
      nativeLayoutSyncPending = false;
      ensureStage();
      ensureModeMenu();
      ensureStageModeButton();
    }
    root.classList.toggle('dsh-stage-active', stageActive);
    root.classList.toggle('dsh-legacy-mode', targetMode === 'legacy');
    root.classList.toggle('dsh-learning-mode', targetMode === 'learning');
    if (stageActive) syncStageViewport();
    if (!stageActive) {
      restorePageLayout();
      syncTranslateButtonPlacement();
      hideModeMenu();
      hideDisplayMenu();
      hideEngineMenu();
      hideKeyPromptModal();
      if (stageModeBtnEl && stageModeBtnEl.parentElement) {
        stageModeBtnEl.parentElement.removeChild(stageModeBtnEl);
      }
      if (stageEl) {
        stageEl.className = '';
        stageEl.style.display = 'none';
      }
      if (legacyViewEl) legacyViewEl.style.display = 'none';
      if (learningViewEl) learningViewEl.style.display = 'none';
      if (speedPanelEl) speedPanelEl.style.display = 'none';
      clearPlayerSlotRect();
      if (targetMode === 'learning') {
        ensureBottom();
        refreshStageMeta();
      } else if (bottomEl) {
        bottomEl.classList.remove('video-overlay');
        bottomEl.style.removeProperty('--dsh-cap-controls-bottom');
        lastOverlayControlsBottom = '';
      }
      if (wasStageActive || shouldResyncNativeLayout) scheduleNativePlayerLayoutSync();
      return;
    }
    syncTranslateButtonPlacement();
    if (stageModeBtnEl) {
      if (stageModeBtnEl.parentElement !== stageEl) {
        stageEl.appendChild(stageModeBtnEl);
      }
      syncStageModeButton();
    }
    stageEl.style.display = 'flex';
    stageEl.className = targetMode;
    legacyViewEl.style.display = 'flex';
    learningViewEl.style.display = 'none';
    ensureBottom();
    refreshStageMeta();
    requestAnimationFrame(syncVideoSlotRect);
    scheduleStageSync();
  }

  function updatePanelTitle() {
    if (!headTitleEl) return;
    const s = settings || DEFAULTS;
    let title = '双语字幕 → ' + (s.targetLang || '简体中文');
    if (lastTranslateError) {
      // 提取错误里的关键信息（如 402 余额不足）
      const err = lastTranslateError;
      if (err.indexOf('402') >= 0 || err.indexOf('Insufficient') >= 0 || err.indexOf('Balance') >= 0) {
        title = '⚠️ 翻译引擎余额不足，请充值或更换 API Key';
      } else if (err.indexOf('401') >= 0) {
        title = '⚠️ API Key 无效，请在设置中检查';
      } else {
        title = '⚠️ 翻译失败: ' + err.slice(0, 40);
      }
    }
    headTitleEl.textContent = title;
    headTitleEl.style.color = lastTranslateError ? '#ff6b6b' : '#ffffff';
  }

  /* ---------------- 主循环 ---------------- */
  function start() {
    if (!isVideoPage()) {
      hideVideoChrome();
      return;
    }
    if (mode === 'off') mode = 'legacy';
    if (!isModeLayoutActive(mode)) setStageMode(mode);
    applyStyles();
    if (sentences.length) buildList();
    if (bottomEl) bottomEl.style.display = mode === 'learning' ? 'flex' : 'block';
    applyBottomStyles();
    document.documentElement.classList.add('dsh-hide-native-cc');
    refreshTranslateButton();
    if (!rafId) rafId = requestAnimationFrame(loop);
    if (mode === 'legacy') scheduleStageSync();
  }

  function stop() {
    if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    setStageMode('off');
    if (bottomEl) bottomEl.style.display = 'none';
    if (speedPanelEl) speedPanelEl.style.display = 'none';
    document.documentElement.classList.remove('dsh-hide-native-cc');
    document.documentElement.classList.remove('dsh-video-paused');
    refreshTranslateButton();
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (rafId) { cancelAnimationFrame(rafId); rafId = null; }
    } else if (enabled && isVideoPage() && !rafId) {
      rafId = requestAnimationFrame(loop);
    }
  });

  function loop() {
    if (!enabled || document.hidden) { rafId = null; return; }
    try {
      scheduleTranslations();
      render();
    } catch (error) {
      console.warn('[subtitle] render cycle error', error);
    }
    rafId = requestAnimationFrame(loop);
    scheduleStageSync();
  }

  function currentTime() {
    const v = videoEl();
    return v ? v.currentTime : -1;
  }

  function clearListContent() {
    for (const container of [listEl, learnListEl]) {
      if (!container) continue;
      while (container.firstChild) container.removeChild(container.firstChild);
    }
    itemEls = [];
    if (learnTabCountEl) learnTabCountEl.textContent = '0';
  }

  // 构建右侧列表（所有句子：原文 + 译文）
  function buildList() {
    if (mode === 'learning') return;
    const container = listEl;
    if (!container) return;
    // 用 replaceChildren 清空（避免 innerHTML 被 Trusted Types 拦截）
    while (container.firstChild) container.removeChild(container.firstChild);
    itemEls = [];
    const showOrig = settings.showOriginal;
    const showTrans = settings.showTranslation;
    if (learnTabCountEl) learnTabCountEl.textContent = String(sentences.length);
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i];
      const item = document.createElement('div');
      item.className = (mode === 'learning') ? 'dsh-learn-item' : 'dsh-item';
      item.dataset.idx = String(i);

      if (mode === 'learning') {
        const meta = document.createElement('div');
        meta.className = 'dsh-learn-item-meta';
        const timeEl = document.createElement('span');
        timeEl.className = 'dsh-learn-item-time';
        timeEl.textContent = formatTime(s.start);
        const copyBtn = document.createElement('button');
        copyBtn.className = 'dsh-learn-item-copy';
        copyBtn.type = 'button';
        copyBtn.textContent = '复制';
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          const txt = s.text + (transCache.has(s.key) ? ('\n' + transCache.get(s.key)) : '');
          navigator.clipboard && navigator.clipboard.writeText(txt).catch(() => {});
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制'; }, 1200);
        });
        meta.append(timeEl, copyBtn);
        item.appendChild(meta);
        if (showOrig) {
          const orig = document.createElement('div');
          orig.className = 'dsh-original';
          orig.textContent = s.text;
          item.appendChild(orig);
        }
        if (showTrans) {
          const trans = document.createElement('div');
          trans.className = 'dsh-translation';
          trans.dataset.key = s.key;
          if (transCache.has(s.key)) trans.textContent = transCache.get(s.key);
          else if (translating.has(s.key)) { trans.textContent = '⏳ 翻译中…'; trans.classList.add('pending'); }
          else { trans.textContent = ''; trans.classList.add('pending'); }
          item.appendChild(trans);
        }
      } else {
        // 行容器：时间戳 + 原文同一行（经典模式字幕风格）
        const line = document.createElement('div');
        line.className = 'dsh-line';

        const timeEl = document.createElement('div');
        timeEl.className = 'dsh-time';
        timeEl.textContent = formatTime(s.start);
        line.appendChild(timeEl);

        // 文本列：原文 + 译文（两行左对齐同一列）
        const body = document.createElement('div');
        body.className = 'dsh-body';
        if (showOrig) {
          const orig = document.createElement('div');
          orig.className = 'dsh-original';
          orig.textContent = s.text;
          body.appendChild(orig);
        }
        if (showTrans) {
          const trans = document.createElement('div');
          trans.className = 'dsh-translation';
          trans.dataset.key = s.key;
          if (transCache.has(s.key)) trans.textContent = transCache.get(s.key);
          else if (translating.has(s.key)) { trans.textContent = '⏳ 翻译中…'; trans.classList.add('pending'); }
          else { trans.textContent = ''; trans.classList.add('pending'); }
          body.appendChild(trans);
        }
        line.appendChild(body);
        item.appendChild(line);
      }

      // 点击跳转播放
      item.addEventListener('click', () => {
        const v = videoEl();
        if (v) {
          autoPausedKey = null;
          lastPlayIdx = i;
          lastPlayTime = s.start;
          if (repeatOn) repeatIdx = i;
          v.currentTime = s.start;
          if (v.paused) v.play().catch(() => {});
        }
      });

      container.appendChild(item);
      itemEls.push(item);
    }
    lastActiveKey = null;
    if (enabled && !document.hidden) {
      requestAnimationFrame(() => {
        refreshVisibleTranslations();
        scheduleTranslations();
      });
    }
  }

  function formatTime(sec) {
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function render() {
    const v = videoEl();
    if (!v) { return; }
    refreshControllers();
    if (mode === 'learning') {
      const mp = document.querySelector('#movie_player');
      if (mp && (!bottomEl || !bottomEl.isConnected || !bottomEl.classList.contains('video-overlay') || bottomEl.parentElement !== mp)) {
        ensureBottom();
        if (bottomEl) bottomEl.style.display = 'flex';
      }
    }
    if (!sentences.length || !bottomEl) { return; }
    const t = v.currentTime;

    // 单句循环（AB）：经典模式与学习模式通用，锁定目标句不越界
    if (repeatOn) {
      if (repeatIdx < 0 || repeatIdx >= sentences.length) {
        repeatIdx = Math.max(0, findActive(t));
      }
      const rs = sentences[repeatIdx];
      if (rs && (t >= rs.end - 0.03 || t < rs.start - 0.2)) {
        v.currentTime = rs.start;
        if (v.paused) v.play().catch(() => {});
        lastPlayIdx = repeatIdx;
        lastPlayTime = rs.start;
        return;
      }
    }

    const idx = findActive(t);
    if (idx < 0) {
      clearBottomCaption();
      if (lastActiveKey !== null) clearHighlight();
      lastPlayIdx = -1;
      lastPlayTime = t;
      return;
    }

    const s = sentences[idx];

    // 句末自动暂停（仅当用户主动开启时生效，每句只暂停一次，点播放后立即顺畅继续）
    if (!v.paused && !repeatOn && autoPause) {
      const delta = lastPlayTime >= 0 ? (t - lastPlayTime) : 0;
      if (lastPlayIdx >= 0 && idx > lastPlayIdx && delta > 0 && delta < 0.45) {
        const prevS = sentences[lastPlayIdx];
        if (prevS && autoPausedKey !== prevS.key) {
          autoPausedKey = prevS.key;
          v.pause();
          const holdT = Math.max(prevS.start, prevS.end - 0.02);
          if (Math.abs(t - holdT) < 0.45) {
            try { v.currentTime = holdT; } catch (e) {}
          }
          refreshControllers();
          return;
        }
      }
      if (t >= s.end - 0.035 && t <= s.end + 0.65 && autoPausedKey !== s.key) {
        autoPausedKey = s.key;
        v.pause();
        refreshControllers();
      }
    }

    if (!v.paused) {
      if (autoPausedKey === s.key && t < s.end - 0.35) {
        autoPausedKey = null;
      }
      lastPlayIdx = idx;
      lastPlayTime = t;
    }

    if (t > s.end + 0.7) {
      clearBottomCaption();
      if (lastActiveKey !== null) clearHighlight();
      return;
    }

    // 右侧面板高亮当前句 + 滚动跟随（经典模式 & 学习模式均同步）
    if (s.key !== lastActiveKey) {
      if (mode === 'learning') lastActiveKey = s.key;
      else highlightActive(idx);
    }
    const near = Math.min(idx + 4, sentences.length);
    for (let i = Math.max(0, idx - 1); i < near; i++) updateItemTranslation(i);

    // 当前句变化时刷新底部字幕
    if (s.key !== lastRenderKey) {
      updateBottom(idx);
    } else if (bottomTransEl && transCache.has(s.key) && bottomTransEl.textContent !== transCache.get(s.key)) {
      bottomTransEl.textContent = transCache.get(s.key);
      bottomTransEl.classList.remove('pending');
    }

    // 底部字幕逐词顺滑高亮（经典模式与学习模式均生效）
    updateWordHighlight(s, t);
  }

  function updateWordHighlight(s, t) {
    if (!wordEls.length) return;
    const v = videoEl();
    const rate = (v && Number.isFinite(v.playbackRate) && v.playbackRate > 0) ? v.playbackRate : 1;
    const paused = !!(v && v.paused);
    const now = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    let active = wordTimes.findIndex((w) => t < w.end);
    if (active < 0) active = wordTimes.length - 1;
    const activeEl = wordEls[active];
    const activeWord = wordTimes[active];
    const inActive = !!(activeWord && t >= activeWord.start && t < activeWord.end);
    const wasActive = !!(activeEl && activeEl.classList.contains('active-current'));
    const elapsedReal = lastWordSyncPerf > 0 ? Math.max(0, (now - lastWordSyncPerf) / 1000) : 0;
    const expectedT = lastWordPaused ? lastWordSyncTime : (lastWordSyncTime + elapsedReal * lastWordRate);
    const drift = lastWordSyncTime >= 0 ? Math.abs(t - expectedT) : Infinity;
    const rateChanged = Math.abs(rate - lastWordRate) > 0.01;
    const stateChanged = paused !== lastWordPaused;
    const needResync = active !== lastWordIdx ||
      inActive !== wasActive ||
      rateChanged ||
      (paused && drift > 0.03) ||
      (!paused && drift > 0.14);
    if (!needResync && !stateChanged) return;
    const sameWordRestart = inActive && wasActive && (rateChanged || (paused ? drift > 0.03 : drift > 0.14));
    for (let i = 0; i < wordEls.length; i++) {
      const el = wordEls[i];
      const w = wordTimes[i];
      const isCurrent = i === active && t >= w.start && t < w.end;
      el.classList.toggle('played', i < active || t >= w.end);
      el.classList.toggle('active', isCurrent || (i === active && t >= w.start));
      el.classList.toggle('active-current', isCurrent);
      if (isCurrent) {
        const duration = Math.max(0.05, w.end - w.start);
        const progress = Math.max(0, Math.min(1, (t - w.start) / duration));
        const durMs = Math.max(40, Math.round((duration / rate) * 1000));
        const delayMs = -Math.round(((duration * progress) / rate) * 1000);
        el.style.setProperty('--dsh-word-dur', durMs + 'ms');
        el.style.setProperty('--dsh-word-delay', delayMs + 'ms');
        if (sameWordRestart) {
          el.classList.remove('active-current');
          void el.offsetWidth;
          el.classList.add('active-current');
        }
      } else {
        el.style.removeProperty('--dsh-word-dur');
        el.style.removeProperty('--dsh-word-delay');
      }
    }
    lastWordIdx = active;
    lastWordRate = rate;
    lastWordPaused = paused;
    lastWordSyncTime = t;
    lastWordSyncPerf = now;
  }

  function clearHighlight() {
    lastActiveKey = null;
    if (!itemEls) return;
    for (const el of itemEls) {
      el.classList.remove('active');
      el.classList.remove('played');
    }
  }

  function clearBottomCaption() {
    if (!bottomEl) return;
    if (bottomEl.classList) bottomEl.classList.add('is-empty');
    if (lastRenderKey === null && bottomOrigEl && !bottomOrigEl.textContent && bottomTransEl && !bottomTransEl.textContent) return;
    if (bottomOrigEl) bottomOrigEl.textContent = '';
    if (bottomTransEl) {
      bottomTransEl.textContent = '';
      bottomTransEl.classList.remove('pending');
    }
    wordEls = [];
    wordTimes = [];
    lastWordIdx = -1;
    lastWordRate = 1;
    lastWordPaused = false;
    lastWordSyncTime = -1;
    lastWordSyncPerf = 0;
    lastRenderKey = null;
  }

  function highlightActive(idx) {
    if (!itemEls || !itemEls[idx]) return;
    lastActiveKey = sentences[idx].key;
    for (let i = 0; i < itemEls.length; i++) {
      itemEls[i].classList.remove('active');
      if (i < idx) itemEls[i].classList.add('played');
      else itemEls[i].classList.remove('played');
    }
    itemEls[idx].classList.add('active');
    // 滚动跟随：让当前句保持在面板可见区域内（偏上 1/3 处）
    const scrollBox = (mode === 'learning') ? learnListEl : listEl;
    if (scrollBox) {
      const target = itemEls[idx];
      const targetRect = target.getBoundingClientRect ? target.getBoundingClientRect() : null;
      const boxRect = scrollBox.getBoundingClientRect ? scrollBox.getBoundingClientRect() : null;
      if (targetRect && boxRect && boxRect.height > 0) {
        const clientHeight = Number.isFinite(scrollBox.clientHeight) && scrollBox.clientHeight > 0
          ? scrollBox.clientHeight
          : boxRect.height;
        const currentTop = Number.isFinite(scrollBox.scrollTop) ? scrollBox.scrollTop : 0;
        const delta = targetRect.top - boxRect.top;
        const desired = currentTop + delta - clientHeight / 3;
        const rawScrollHeight = Number(scrollBox.scrollHeight);
        const maxTop = Number.isFinite(rawScrollHeight) && rawScrollHeight > 0
          ? Math.max(0, rawScrollHeight - clientHeight)
          : Number.POSITIVE_INFINITY;
        const nextTop = Math.max(0, Math.min(maxTop, desired));
        const distance = Math.abs(nextTop - currentTop);
        const behavior = distance > Math.max(400, clientHeight) ? 'instant' : 'smooth';
        if (typeof scrollBox.scrollTo === 'function') {
          scrollBox.scrollTo({ top: nextTop, behavior });
        } else {
          scrollBox.scrollTop = nextTop;
        }
      }
    }
  }

  function updateItemTranslation(idx) {
    if (!itemEls || !itemEls[idx]) return;
    const item = itemEls[idx];
    const trans = item.querySelector('.dsh-translation');
    if (!trans) return;
    const key = sentences[idx].key;
    if (transCache.has(key)) {
      if (trans.textContent !== transCache.get(key)) trans.textContent = transCache.get(key);
      trans.classList.remove('pending');
      trans.classList.remove('error');
    } else if (translating.has(key)) {
      if (trans.textContent !== '⏳ 翻译中…') { trans.textContent = '⏳ 翻译中…'; trans.classList.add('pending'); }
      trans.classList.remove('error');
    } else if (failedKeys.has(key)) {
      if (trans.textContent !== '⚠️ 翻译失败') { trans.textContent = '⚠️ 翻译失败'; trans.classList.remove('pending'); trans.classList.add('error'); }
    }
  }

  function getVisibleSentenceRange(lookahead = 5) {
    if (mode === 'learning') return null;
    const scrollBox = listEl;
    if (!scrollBox || !itemEls || !itemEls.length) return null;
    const boxRect = scrollBox.getBoundingClientRect();
    if (!boxRect || boxRect.height <= 0) return null;

    // itemEls 按正常文档流排列，纵坐标单调递增，二分查找首个/末个与可视区相交的条目。
    let lo = 0;
    let hi = itemEls.length - 1;
    let start = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const el = itemEls[mid];
      if (!el) {
        lo = mid + 1;
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.bottom > boxRect.top) {
        start = mid;
        hi = mid - 1;
      } else {
        lo = mid + 1;
      }
    }
    if (start < 0) return null;

    lo = start;
    hi = itemEls.length - 1;
    let end = start - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const el = itemEls[mid];
      if (!el) {
        hi = mid - 1;
        continue;
      }
      const r = el.getBoundingClientRect();
      if (r.top < boxRect.bottom) {
        end = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (end < start) return null;

    return {
      start,
      end: Math.min(itemEls.length - 1, end + Math.max(0, lookahead | 0))
    };
  }

  function refreshVisibleTranslations() {
    const range = getVisibleSentenceRange(2);
    if (!range) return;
    for (let i = range.start; i <= range.end; i++) {
      updateItemTranslation(i);
    }
  }

  function pickTranslationCandidateIndices(activeIdx, visibleRange, total) {
    if (!total || total <= 0) return [];
    const seen = new Set();
    const out = [];
    const push = (i) => {
      if (i < 0 || i >= total || seen.has(i)) return;
      seen.add(i);
      out.push(i);
    };
    const startIdx = activeIdx >= 0 ? activeIdx : 0;
    // 1. 当前播放句及后续 3 句（最高优先级）
    for (let i = startIdx; i < Math.min(startIdx + 4, total); i++) push(i);
    // 2. 右侧面板当前可见区域（含预翻 5 句）
    if (visibleRange) {
      for (let i = visibleRange.start; i <= visibleRange.end; i++) push(i);
    }
    // 3. 渐进补齐后续及前序未翻译句子（受 MAX_INFLIGHT_TRANSLATIONS 控制并发）
    for (let i = startIdx + 4; i < total; i++) push(i);
    for (let i = 0; i < startIdx; i++) push(i);
    return out;
  }

  function findActive(t) {
    let lo = 0, hi = sentences.length - 1, ans = -1;
    while (lo <= hi) {
      const m = (lo + hi) >> 1;
      if (sentences[m].start <= t) { ans = m; lo = m + 1; }
      else hi = m - 1;
    }
    return ans;
  }

  function canScheduleKey(key, now) {
    if (transCache.has(key) || translating.has(key) || failedKeys.has(key)) return false;
    const meta = retryMeta.get(key);
    if (!meta) return true;
    return now >= meta.nextAt;
  }

  function shouldUseBatchTranslation() {
    if (!settings || settings.batchTranslateEnabled === false) return false;
    const prov = settings.provider;
    return typeof isPaidProvider === 'function'
      ? isPaidProvider(prov)
      : Boolean(prov && prov !== 'google');
  }

  function getBatchChunkSize(firstIdx, activeIdx) {
    const raw = settings && settings.batchSize;
    const num = typeof raw === 'number' ? raw : Number(raw);
    const configured = Number.isFinite(num)
      ? Math.min(20, Math.max(4, Math.round(num)))
      : 10;
    if (
      activeIdx >= 0 &&
      firstIdx === activeIdx &&
      sentences[activeIdx] &&
      !transCache.has(sentences[activeIdx].key)
    ) {
      return Math.min(URGENT_BATCH_SIZE, configured);
    }
    return configured;
  }

  function getCurrentVideoTitle() {
    try {
      if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
        const el = document.querySelector('ytd-watch-metadata h1, #title h1, h1.ytd-video-primary-info-renderer');
        const txt = el && typeof el.textContent === 'string' ? el.textContent.trim() : '';
        if (txt) return txt.slice(0, 160);
      }
      if (typeof document !== 'undefined' && typeof document.title === 'string') {
        return document.title.replace(/\s*-\s*YouTube\s*$/i, '').trim().slice(0, 160);
      }
    } catch (e) { /* ignore */ }
    return '';
  }

  function buildBatchContext(startIdx) {
    const context = {};
    const title = getCurrentVideoTitle();
    if (title) context.title = title;
    const preceding = [];
    for (let j = Math.max(0, startIdx - BATCH_CONTEXT_WINDOW); j < startIdx; j++) {
      const prev = sentences[j];
      if (!prev || !prev.text) continue;
      const item = { text: prev.text.slice(0, 400) };
      if (transCache.has(prev.key)) {
        item.translated = String(transCache.get(prev.key)).slice(0, 400);
      }
      preceding.push(item);
    }
    if (preceding.length) context.preceding = preceding;
    return context;
  }

  function collectContiguousBatch(firstIdx, maxCount, now) {
    const batch = [];
    let totalChars = 0;
    for (let j = firstIdx; j < sentences.length && batch.length < maxCount; j++) {
      const s = sentences[j];
      if (!s || !canScheduleKey(s.key, now)) break;
      const len = s.text ? s.text.length : 0;
      if (batch.length > 0 && totalChars + len > BATCH_MAX_CHARS) break;
      batch.push(j);
      totalChars += len;
    }
    return batch;
  }

  async function translateBatchChunk(batchIndices, context) {
    const myGen = translationGen;
    const batchEntries = [];
    for (const idx of batchIndices) {
      const s = sentences[idx];
      if (!s) continue;
      batchEntries.push({ idx, s, key: s.key });
    }
    if (!batchEntries.length) return;
    const items = batchEntries.map((entry) => ({ id: entry.idx, text: entry.s.text }));
    for (const entry of batchEntries) {
      translating.add(entry.key);
      updateItemTranslation(entry.idx);
    }
    inflightBatches += 1;
    try {
      const resp = await chrome.runtime.sendMessage({
        type: 'TRANSLATE_BATCH',
        items,
        context
      });
      if (myGen !== translationGen) return;
      if (resp && resp.ok && Array.isArray(resp.results)) {
        const byId = new Map();
        for (const r of resp.results) {
          if (!r || r.id === undefined || r.id === null) continue;
          byId.set(Number(r.id), r);
        }
        const cacheEntries = [];
        let anySuccess = false;
        let anyFailure = false;
        for (const entry of batchEntries) {
          const itemRes = byId.get(entry.idx);
          if (itemRes && itemRes.ok && typeof itemRes.translated === 'string' && itemRes.translated) {
            retryMeta.delete(entry.key);
            failedKeys.delete(entry.key);
            transCache.set(entry.key, itemRes.translated);
            cacheEntries.push([entry.key, itemRes.translated]);
            if (bottomTransEl && lastRenderKey === entry.key) {
              bottomTransEl.textContent = itemRes.translated;
              bottomTransEl.classList.remove('pending');
            }
            anySuccess = true;
          } else {
            anyFailure = true;
            recordTranslationFailure(
              entry.key,
              itemRes || { error: '批量翻译缺少条目结果', category: 'invalid-response' }
            );
          }
        }
        if (cacheEntries.length) persistCacheBatch(cacheEntries);
        if (anySuccess && !anyFailure) lastTranslateError = '';
      } else {
        for (const entry of batchEntries) {
          recordTranslationFailure(entry.key, resp);
        }
      }
    } catch (e) {
      if (myGen !== translationGen) return;
      const errMsg = String((e && e.message) || e);
      for (const entry of batchEntries) {
        recordTranslationFailure(entry.key, errMsg);
      }
    } finally {
      for (const entry of batchEntries) {
        translating.delete(entry.key);
      }
      inflightBatches = Math.max(0, inflightBatches - 1);
      if (myGen === translationGen) {
        for (const entry of batchEntries) {
          updateItemTranslation(entry.idx);
        }
        if (enabled && !document.hidden) {
          setTimeout(() => scheduleTranslations(), 0);
        }
      }
    }
  }

  function scheduleTranslations() {
    if (!sentences.length || !enabled || document.hidden) return;
    const now = Date.now();
    if (now < cooldownUntil) return;
    const t = currentTime();
    const idx = t >= 0 ? findActive(t) : 0;
    const visibleRange = getVisibleSentenceRange(6);
    const candidates = pickTranslationCandidateIndices(idx, visibleRange, sentences.length);
    if (shouldUseBatchTranslation()) {
      if (inflightBatches >= MAX_INFLIGHT_BATCHES) return;
      for (const firstIdx of candidates) {
        if (inflightBatches >= MAX_INFLIGHT_BATCHES) break;
        const s = sentences[firstIdx];
        if (!s || !canScheduleKey(s.key, now)) continue;
        const chunkSize = getBatchChunkSize(firstIdx, idx);
        const batch = collectContiguousBatch(firstIdx, chunkSize, now);
        if (!batch.length) continue;
        const context = buildBatchContext(batch[0]);
        translateBatchChunk(batch, context);
      }
      return;
    }
    if (translating.size >= MAX_INFLIGHT_TRANSLATIONS) return;
    for (const i of candidates) {
      if (translating.size >= MAX_INFLIGHT_TRANSLATIONS) break;
      const s = sentences[i];
      if (!s || !canScheduleKey(s.key, now)) continue;
      translateSentence(s, i);
    }
  }

  function recordTranslationFailure(key, respOrError) {
    const errText = typeof respOrError === 'string'
      ? respOrError
      : (respOrError && respOrError.error) || '翻译失败';
    const category = respOrError && respOrError.category;
    const isAuthOrConfig = category === 'authentication' || category === 'configuration';
    const isPermanent = isAuthOrConfig || category === 'non-retryable' || category === 'invalid-response';
    const prev = retryMeta.get(key) || { attempts: 0, nextAt: 0 };
    const nextAttempts = prev.attempts + 1;
    if (isPermanent || nextAttempts >= MAX_SENTENCE_RETRIES) {
      failedKeys.add(key);
      retryMeta.delete(key);
    } else {
      const backoffMs = Math.min(8000, 2000 * Math.pow(2, prev.attempts));
      retryMeta.set(key, { attempts: nextAttempts, nextAt: Date.now() + backoffMs });
    }
    if (category === 'rate-limited' || isAuthOrConfig) {
      cooldownUntil = Date.now() + 8000;
    }
    lastTranslateError = errText;
    updatePanelTitle();
  }

  async function translateSentence(s, idx) {
    const myGen = translationGen;
    translating.add(s.key);
    if (typeof idx === 'number') updateItemTranslation(idx);
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'TRANSLATE', text: s.text });
      if (myGen !== translationGen) return;
      if (resp && resp.ok && resp.translated) {
        retryMeta.delete(s.key);
        failedKeys.delete(s.key);
        transCache.set(s.key, resp.translated);
        persistCache(s.key, resp.translated);
        // 若正是底部字幕当前显示句，实时填充译文
        if (bottomTransEl && lastRenderKey === s.key) {
          bottomTransEl.textContent = resp.translated;
          bottomTransEl.classList.remove('pending');
        }
        lastTranslateError = '';
      } else {
        recordTranslationFailure(s.key, resp);
      }
    } catch (e) {
      if (myGen !== translationGen) return;
      recordTranslationFailure(s.key, String(e && e.message || e));
    } finally {
      translating.delete(s.key);
      if (myGen === translationGen && typeof idx === 'number') {
        updateItemTranslation(idx);
      }
      if (myGen === translationGen && enabled && !document.hidden) {
        setTimeout(() => scheduleTranslations(), 0);
      }
    }
  }

  /* ---------------- 缓存持久化 ---------------- */
  function cachePrefix(videoId) {
    const src = (settings && settings.sourceLang) || 'auto';
    const lang = (settings && settings.targetLang) || '简体中文';
    const prov = (settings && settings.provider) || 'google';
    const model = (settings && settings.model) || '';
    const promptTag = (settings && settings.promptCacheTag) || '';
    return `${videoId}:${src}:${lang}:${prov}:${model}:${promptTag ? promptTag + ':' : ''}`;
  }

  let cacheLoadGen = 0;

  async function loadCacheFor(videoId) {
    const myGen = ++cacheLoadGen;
    const prefix = cachePrefix(videoId);
    try {
      const data = await chrome.storage.local.get('transcache');
      if (myGen !== cacheLoadGen || videoId !== currentVideoId) return;
      const cache = data.transcache || {};
      transCache.clear();
      for (const k in cache) {
        if (k.indexOf(prefix) === 0) transCache.set(k, cache[k]);
      }
      if (sentences.length && itemEls && itemEls.length) {
        refreshVisibleTranslations();
      }
    } catch (e) { /* ignore */ }
  }

  function persistCacheBatch(entries) {
    if (!entries || !entries.length) return;
    chrome.storage.local.get('transcache', (data) => {
      const c = data.transcache || {};
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;
        c[entry[0]] = entry[1];
      }
      const keys = Object.keys(c);
      if (keys.length > 600) {
        keys.sort();
        for (let i = 0; i < keys.length - 600; i++) delete c[keys[i]];
      }
      chrome.storage.local.set({ transcache: c });
    });
  }

  function persistCache(key, text) {
    persistCacheBatch([[key, text]]);
  }

  /* ---------------- 视频检测 / SPA 导航 ---------------- */
  function getVideoIdFromUrl() {
    const u = new URL(location.href);
    if (u.hostname.endsWith('youtube.com')) {
      if (u.pathname.startsWith('/watch')) return u.searchParams.get('v');
      if (u.pathname.startsWith('/shorts/')) return u.pathname.split('/')[2] || null;
      if (u.pathname.startsWith('/embed/')) return u.pathname.split('/')[2] || null;
    }
    return null;
  }

  let navTimer = null;
  window.addEventListener('yt-navigate-finish', () => {
    clearTimeout(navTimer);
    navTimer = setTimeout(() => checkVideo(true), 700);
  });
  window.addEventListener('yt-page-data-updated', () => {
    clearTimeout(navTimer);
    navTimer = setTimeout(() => checkVideo(false), 900);
  });

  let acquireGen = 0;

  async function checkVideo(force) {
    const id = getVideoIdFromUrl();
    if (!id) {
      acquireGen += 1;
      translationGen += 1;
      acquiring = false;
      currentVideoId = null;
      cues = [];
      sentences = [];
      transCache.clear();
      hideVideoChrome();
      return;
    }
    scheduleMount();
    if (id === currentVideoId && !force) return;
    acquireGen += 1;
    translationGen += 1;
    acquiring = false;
    currentVideoId = id;
    cues = [];
    sentences = [];
    clearBottomCaption();
    clearListContent();
    lastActiveKey = null;
    lastRenderKey = null;
    autoPausedKey = null;
    repeatIdx = -1;
    lastPlayIdx = -1;
    lastPlayTime = -1;
    refreshStageMeta();
    lastHtml = null;
    failedKeys.clear();
    retryMeta.clear();
    cooldownUntil = 0;
    const myGen = acquireGen;
    await loadCacheFor(id);
    if (myGen !== acquireGen) return;
    if (enabled) acquireAndLoad();
  }

  /* ================================================================
   * 字幕获取管线（通过播放器自身请求获取字幕）
   * 优先级：拦截缓存（播放器自己拉的）→ refetch HTML → timedtext →
   *         transcript API → nudge+拦截 → 转录稿面板
   * ================================================================ */

  async function acquireAndLoad() {
    if (acquiring) return;
    const myGen = ++acquireGen;
    const targetVideoId = currentVideoId;
    if (!targetVideoId) return;
    const isStale = () => myGen !== acquireGen || currentVideoId !== targetVideoId || getVideoIdFromUrl() !== targetVideoId;
    acquiring = true;
    try {
      diag('视频 ' + targetVideoId + '：开始获取字幕…', true);

      // --- Stage 0: 等播放器就绪（document_start 时播放器未渲染）---
      await waitForPlayer(10000);
      if (isStale()) return;

      // --- Stage A: nudge 让播放器自己拉字幕（CC 按钮 / toggleSubtitles）---
      // 播放器自己的请求会带有效签名+POT，被 bridge 的 XHR hook 拦截缓存。
      let nudged = await bridgeNudge();
      if (isStale()) return;
      // nudge 失败重试（最多 3 次，间隔 1s）
      for (let i = 0; i < 3 && !nudged.ok; i++) {
        await sleep(1000);
        if (isStale()) return;
        nudged = await bridgeNudge();
        if (isStale()) return;
      }
      diag(nudged.ok ? '已触发播放器请求字幕 (nudge=' + nudged.via + ')' : '播放器 nudge 失败', true);

      // 等拦截缓存（最多 8s）
      let intercepted = [];
      if (nudged.ok) {
        intercepted = await waitIntercepted(12000);
        if (isStale()) return;
        diag('拦截到字幕请求 ' + intercepted.length + ' 条', true);
      }

      // --- Stage B: 拦截缓存中找目标轨道（严格按源语言/英文优先，排除目标语言与聊天轨）---
      let got = [];
      let fallbackIntercepted = [];
      let fallbackInterceptedLang = '';
      let sawChatCandidate = false;
      const acceptCandidate = (candidate, candidateIsChat) => {
        if (!candidate || !candidate.length) return false;
        if (candidateIsChat) {
          sawChatCandidate = true;
          return false;
        }
        if (!got.length) {
          got = candidate;
          return true;
        }
        if (candidateIsBetter(candidate, got)) {
          got = candidate;
          return true;
        }
        return false;
      };
      const consider = (list) => {
        if (!list || !list.length) return false;
        const clean = normalizeCues(list);
        return acceptCandidate(clean, looksLikeChatCues(clean));
      };
      const needsMoreCoverage = () => !got.length || isCueCoverageIncomplete(got);

      if (intercepted.length) {
        if (intercepted.some((it) => isChatTrack(it))) sawChatCandidate = true;
        const picked = pickFromIntercepted(intercepted, { allowFallback: false });
        if (picked.track) {
          let pickedCues = picked.cues;
          if (!pickedCues.length && picked.track.url) {
            pickedCues = await fetchTimedText(picked.track.url, true);
            if (isStale()) return;
          }
          if (pickedCues.length) {
            const cleanPicked = normalizeCues(pickedCues);
            const pickedIsChat = isChatTrack(picked.track) || looksLikeChatCues(cleanPicked);
            const accepted = acceptCandidate(cleanPicked, pickedIsChat);
            if (accepted) {
              diag('已拦截字幕轨道: ' + (trackDisplayName(picked.track) || picked.track.lang || '?') + (picked.track.kind === 'asr' ? ' (自动)' : ' (人工)'), true);
            } else if (pickedIsChat) {
              diag('已忽略聊天回放字幕轨', true);
            }
          }
        }
        if (!got.length) {
          const remainingIntercepted = picked.track
            ? intercepted.filter((it) => it && it.url !== picked.track.url)
            : intercepted;
          const fb = pickFromIntercepted(remainingIntercepted, { allowFallback: true });
          if (fb.track) {
            let fbCues = fb.cues;
            if (!fbCues.length && fb.track.url) {
              fbCues = await fetchTimedText(fb.track.url, true);
              if (isStale()) return;
            }
            if (fbCues.length) {
              fallbackIntercepted = normalizeCues(fbCues);
              fallbackInterceptedLang = trackDisplayName(fb.track) || fb.track.lang || '?';
              diag('拦截轨道 ' + fallbackInterceptedLang + ' 将作为兜底，尝试改拉更匹配源语言的轨道…', true);
            }
          }
        }
      }

      // --- Stage C: refetch HTML + timedtext（优先选中英文字幕或用户指定的 sourceLang）---
      if (needsMoreCoverage()) {
        diag(got.length ? '已获取字幕覆盖不足，尝试直接拉取更完整轨道…' : '拦截无匹配轨道，尝试直接拉取…', true);
        let tracks = await tracksFromBridge(1500);
        if (isStale()) return;
        if (!tracks.length) tracks = await tracksFromRefetch();
        if (isStale()) return;
        if (tracks.length) {
          if (tracks.some((t) => isChatTrack(t))) sawChatCandidate = true;
          const track = pickTrack(tracks);
          if (track) {
            diag('选中轨道 ' + (trackDisplayName(track) || track.languageCode || track.vssId || '?') + (track.kind === 'asr' ? ' (自动)' : ' (人工)'), true);
            let candidate = await fetchTimedText(track.baseUrl, true);
            if (isStale()) return;
            if (!candidate.length) candidate = await fetchTimedText(track.baseUrl, false);
            if (isStale()) return;
            if (!candidate.length) {
              const potRes = await bridgeRequest({ __dshYTRequest: 'borrowPot', url: track.baseUrl }, '__dshYTPot', 2000);
              if (isStale()) return;
              if (potRes && potRes.url && potRes.url !== track.baseUrl) {
                candidate = await fetchTimedText(potRes.url, true);
                if (isStale()) return;
              }
            }
            if (candidate.length) {
              const cleanCandidate = normalizeCues(candidate);
              const candidateIsChat = isChatTrack(track) || looksLikeChatCues(cleanCandidate);
              acceptCandidate(cleanCandidate, candidateIsChat);
            }
          }
        }
      }

      // --- Stage D: get_transcript API ---
      if (needsMoreCoverage()) {
        diag('timedtext 为空或覆盖不足，尝试 transcript API…', true);
        const apiCues = await fetchViaTranscriptApi(isStale);
        if (isStale()) return;
        consider(apiCues);
      }

      // --- Stage E: 转录稿面板兜底 ---
      if (needsMoreCoverage()) {
        diag('尝试打开转录稿面板并加载全部字幕…', true);
        const panelCues = await fetchViaPanel(isStale);
        if (isStale()) return;
        consider(panelCues);
      }

      // --- Stage F: 仅当直接拉取全失败时，才退回已拦截到的非首选语言轨道 ---
      if (!got.length && fallbackIntercepted.length) {
        diag('回退使用已拦截字幕轨道: ' + fallbackInterceptedLang, true);
        got = fallbackIntercepted;
      }

      if (!got.length) {
        diag(sawChatCandidate
          ? '仅检测到聊天回放字幕，已忽略（它不是视频语音字幕）'
          : '未能获取字幕（视频可能无字幕或被 YouTube 限制）', true);
        return;
      }

      if (isStale()) return;

      // --- 归一化 ---
      got = normalizeCues(got);
      cues = got;
      computeSentences();
      ensureBottom();
      if (sentences.length) updateBottom(0);
      if (sentences.length) buildList();
      refreshStageMeta();
      updatePanelTitle();
      if (diagEl) diagEl.style.display = 'none';
      if (enabled) start();
    } finally {
      if (myGen === acquireGen) acquiring = false;
    }
  }

  /* ---------- bridge 通信封装 ---------- */

  function hookBridge() {
    if (bridgeInjected) return;
    bridgeInjected = true;
    // page-bridge.js 由 manifest 的 MAIN world content script 在 document_start 注入。
    // 不再向页面插入 inline script，避免触发 YouTube 的 CSP 限制。
  }

  function bridgeRequest(payload, replyKey, timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const onMsg = (ev) => {
        if (ev.source !== window) return;
        const d = ev.data;
        if (d && d[replyKey] && d[replyKey].videoId === currentVideoId) {
          if (done) return;
          done = true;
          window.removeEventListener('message', onMsg);
          clearTimeout(timer);
          resolve(d[replyKey]);
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage(Object.assign({ __dshYTRequest: payload.__dshYTRequest, videoId: currentVideoId }, payload), '*');
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        resolve(null);
      }, timeoutMs);
    });
  }

  async function bridgeNudge() {
    const r = await bridgeRequest({ __dshYTRequest: 'nudge' }, '__dshYTNudge', 3000);
    if (r && r.result && r.result.ok) return r.result;
    return { ok: false };
  }

  // 等待 YouTube 播放器就绪（#movie_player 出现且可 getPlayerResponse）
  function waitForPlayer(timeoutMs) {
    return new Promise((resolve) => {
      const start = Date.now();
      const check = () => {
        const el = document.querySelector('#movie_player');
        const v = document.querySelector('video');
        if (v && (v.readyState >= 1 || (Number.isFinite(v.duration) && v.duration > 0))) {
          resolve(true);
          return;
        }
        if (!v && el && Date.now() - start > 1500) {
          resolve(true);
          return;
        }
        if (Date.now() - start > timeoutMs) { resolve(false); return; }
        setTimeout(check, 300);
      };
      check();
    });
  }

  // 等待拦截缓存出现（bridge 会推 __dshYTSubtitleLoaded 事件）
  function waitIntercepted(timeoutMs) {
    return new Promise((resolve) => {
      const currentItems = (items) => (items || []).filter((it) => it && it.v === currentVideoId);
      let done = false;
      let waitTimer = null;
      let graceTimer = null;
      let latestItems = [];
      const clearTimers = () => {
        if (waitTimer) clearTimeout(waitTimer);
        if (graceTimer) clearTimeout(graceTimer);
      };
      const finish = (items) => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        clearTimers();
        resolve(currentItems(items && items.length ? items : latestItems));
      };
      const acceptDump = (items) => {
        const current = currentItems(items);
        if (current.length) latestItems = current;
        if (!current.length) return;
        if (current.some((it) => !isChatTrack(it))) {
          finish(current);
          return;
        }
        if (!graceTimer) {
          graceTimer = setTimeout(() => finish(latestItems), 1200);
        }
      };
      const onMsg = (ev) => {
        if (ev.source !== window) return;
        const d = ev.data;
        if (d && d.__dshYTSubtitleLoaded) {
          // 收到推送后再 dump 一次
          bridgeRequest({ __dshYTRequest: 'dumpIntercepted' }, '__dshYTDump', 6000).then((dump2) => {
            if (!done) acceptDump(dump2 && dump2.items);
          });
        }
      };
      window.addEventListener('message', onMsg);
      waitTimer = setTimeout(async () => {
        if (done) return;
        const dump2 = await bridgeRequest({ __dshYTRequest: 'dumpIntercepted' }, '__dshYTDump', 6000);
        finish(dump2 && dump2.items);
      }, timeoutMs);
      bridgeRequest({ __dshYTRequest: 'dumpIntercepted' }, '__dshYTDump', 6000).then((dump) => {
        if (!done) acceptDump(dump && dump.items);
      });
    });
  }

  const TARGET_LANG_CODE_MAP = {
    '简体中文': 'zh-cn',
    '繁體中文': 'zh-tw',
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

  function normLangCode(code) {
    const v = String(code || '').trim().toLowerCase().replace(/_/g, '-');
    if (v === 'zh-hans' || v === 'zh-sg') return 'zh-cn';
    if (v === 'zh-hant' || v === 'zh-hk' || v === 'zh-mo') return 'zh-tw';
    return v;
  }

  function langMatches(trackCode, wantCode) {
    const t = normLangCode(trackCode);
    const w = normLangCode(wantCode);
    if (!t || !w) return false;
    if (t === w) return true;
    const tBase = t.split('-')[0];
    const wBase = w.split('-')[0];
    // 中文区分简繁（避免 zh-tw 与 zh-cn 误配，仅当 want='zh' 时通配）
    if (wBase === 'zh' && w !== 'zh') return false;
    return tBase === wBase;
  }

  function isManualTrack(track) {
    if (!track || track.kind === 'asr') return false;
    if (track.vssId) {
      return track.vssId.indexOf('.') === 0 && track.vssId.indexOf('-t') < 0;
    }
    return true;
  }

  const CHAT_TRACK_NAME_RE = /(?:twitch\s*chat|live[\s-]*(?:stream[\s-]*)?(?:chat|comments)|stream[\s-]*chat|chat\s*(?:replay|log|transcript|subtitles?)|直播(?:间)?聊天|聊天(?:室|回放)|弹幕|チャット|채팅)/i;

  function trackDisplayName(track) {
    if (!track) return '';
    const name = track.name;
    if (typeof name === 'string') return name;
    if (name && typeof name === 'object') {
      if (typeof name.simpleText === 'string') return name.simpleText;
      if (Array.isArray(name.runs)) return name.runs.map((r) => (r && r.text) || '').join('');
    }
    return typeof track.trackName === 'string' ? track.trackName : '';
  }

  function isChatTrack(track) {
    return CHAT_TRACK_NAME_RE.test(trackDisplayName(track));
  }

  // 统一选轨逻辑：
  // 1. 排除 YouTube 自动翻译轨（tlang 非空）。
  // 2. 只接受语音/正常字幕轨，彻底排除「Live-stream chat / Twitch Chat」等聊天回放字幕。
  // 3. 若用户显式设置了 sourceLang（非 auto），优先该语言（人工 > 自动），allowFallback=false 时不匹配则返回 null。
  // 4. 若为 auto：避开目标语言（避免把中文译文当原文再翻译成中文），优先英文人工 > 英文自动 > 其他非目标人工 > 其他非目标自动。
  function selectPreferredTrack(tracks, opts) {
    const allowFallback = !opts || opts.allowFallback !== false;
    if (!tracks || !tracks.length) return null;
    const sourceLang = normLangCode((opts && opts.sourceLang) || (settings && settings.sourceLang) || 'auto');
    const targetName = (opts && opts.targetLang) || (settings && settings.targetLang) || '简体中文';
    const targetCode = TARGET_LANG_CODE_MAP[targetName] || '';

    const clean = tracks.filter((t) => t && !t.tlang);
    if (!clean.length) return null;
    const nonChat = clean.filter((t) => !isChatTrack(t));
    if (!nonChat.length) return null;
    const preferred = nonChat;
    const getCode = (t) => t.languageCode || t.lang || '';
    const matchExplicit = (pool) => {
      const exactManual = pool.find((t) => isManualTrack(t) && normLangCode(getCode(t)) === sourceLang);
      if (exactManual) return exactManual;
      const baseManual = pool.find((t) => isManualTrack(t) && langMatches(getCode(t), sourceLang));
      if (baseManual) return baseManual;
      const exactAsr = pool.find((t) => !isManualTrack(t) && normLangCode(getCode(t)) === sourceLang);
      if (exactAsr) return exactAsr;
      const baseAsr = pool.find((t) => !isManualTrack(t) && langMatches(getCode(t), sourceLang));
      if (baseAsr) return baseAsr;
      return null;
    };

    if (sourceLang && sourceLang !== 'auto') {
      const matched = matchExplicit(preferred);
      if (matched) return matched;
      return allowFallback ? (preferred.find(isManualTrack) || preferred[0]) : null;
    }

    // auto 模式：先剔除与目标语言相同的轨道（除非只剩目标语言轨道）
    const nonTarget = targetCode
      ? preferred.filter((t) => !langMatches(getCode(t), targetCode))
      : preferred;
    const pool = nonTarget.length ? nonTarget : preferred;

    const wantEnglish = !targetCode || !langMatches('en', targetCode);
    if (wantEnglish) {
      const enManual = pool.find((t) => isManualTrack(t) && langMatches(getCode(t), 'en'));
      if (enManual) return enManual;
      const enAsr = pool.find((t) => !isManualTrack(t) && langMatches(getCode(t), 'en'));
      if (enAsr) return enAsr;
      if (!allowFallback) return null;
    }

    if (!allowFallback && nonTarget.length === 0) return null;
    return pool.find(isManualTrack) || pool[0];
  }

  // 从拦截缓存里选轨道（返回 { track, cues }）
  function pickFromIntercepted(items, opts) {
    if (!items || !items.length) return { track: null, cues: [] };
    const local = items.filter((it) => it && it.v === currentVideoId && !it.tlang);
    if (!local.length) return { track: null, cues: [] };
    const chosen = selectPreferredTrack(local, opts);
    if (!chosen) return { track: null, cues: [] };
    if (typeof chosen.raw !== 'string' || !chosen.raw) return { track: chosen, cues: [] };
    try {
      const j = JSON.parse(chosen.raw);
      return { track: chosen, cues: cuesFromJson3(j) };
    } catch (e) {
      return { track: chosen, cues: [] };
    }
  }

  // 旧的 bridge 轨道请求（保留用于 refetch 兜底）
  function tracksFromBridge(timeoutMs) {
    return new Promise((resolve) => {
      let done = false;
      const finish = (tracks) => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        clearTimeout(timer);
        resolve((tracks || []).filter((t) => t && t.baseUrl));
      };
      const onMsg = (ev) => {
        if (ev.source !== window) return;
        const d = ev.data;
        if (d && d.__dshYTCaptions && d.__dshYTCaptions.videoId === currentVideoId) {
          finish(d.__dshYTCaptions.tracks);
        }
      };
      window.addEventListener('message', onMsg);
      window.postMessage({ __dshYTRequest: 'captions', videoId: currentVideoId }, '*');
      const timer = setTimeout(() => finish([]), timeoutMs);
    });
  }

  // 重新 fetch watch 页 HTML 提取轨道（fresh 签名），并缓存 HTML。
  async function tracksFromRefetch() {
    try {
      const resp = await fetch(location.href, { credentials: 'include' });
      if (!resp.ok) return [];
      const html = await resp.text();
      lastHtml = html;
      const pr = extractPlayerResponse(html);
      if (!pr || !pr.captions) return [];
      const list = (pr.captions.playerCaptionsTracklistRenderer || {}).captionTracks || [];
      return list.filter((t) => t && t.baseUrl).map((t) => ({
        baseUrl: t.baseUrl,
        name: t.name || '',
        vssId: t.vssId || '',
        languageCode: t.languageCode || '',
        kind: t.kind || '',
        trackName: t.trackName || '',
        tlang: t.tlang || ''
      }));
    } catch (e) {
      return [];
    }
  }

  function pickTrack(tracks) {
    return selectPreferredTrack(tracks, { allowFallback: true });
  }

  /* ---------- Path 1/2: timedtext ---------- */

  async function fetchTimedText(baseUrl, asJson3) {
    try {
      const u = new URL(baseUrl);
      u.searchParams.delete('tlang'); // 确保不会误拉 YouTube 自动翻译轨作为原文
      if (asJson3) {
        u.searchParams.set('fmt', 'json3');
      }
      const url = u.toString();
      const resp = await fetch(url, { credentials: 'include' });
      if (!resp.ok) return [];
      const text = await resp.text();
      if (!text.trim()) return [];
      if (text.length > MAX_TIMEDTEXT_CHARS) return [];
      if (asJson3) {
        const j = JSON.parse(text);
        return cuesFromJson3(j);
      }
      // XML（legacy）
      if (text.indexOf('<text') < 0) return [];
      const doc = new DOMParser().parseFromString(text, 'text/xml');
      const nodes = doc.querySelectorAll('text');
      const out = [];
      for (const n of nodes) {
        const start = parseFloat(n.getAttribute('start') || '0');
        const dur = parseFloat(n.getAttribute('dur') || '0');
        const t = (n.textContent || '').replace(/\s+/g, ' ').trim();
        if (t) out.push({ start, end: start + dur, text: t });
      }
      return out;
    } catch (e) {
      return [];
    }
  }

  /* ---------- Path 3: get_transcript API ---------- */

  async function fetchViaTranscriptApi(shouldStop) {
    const cues = [];
    const seenCueKeys = new Set();
    try {
      let html = lastHtml;
      if (!html) {
        const resp = await fetch(location.href, { credentials: 'include' });
        if (!resp.ok) return [];
        html = await resp.text();
        lastHtml = html;
      }
      const { apiKey, visitorData, clientVersion, idToken, params } = extractInnertube(html);
      if (!apiKey || !params) return [];

      const sourceLangPref = normLangCode((settings && settings.sourceLang) || 'auto');
      const hl = (sourceLangPref && sourceLangPref !== 'auto') ? sourceLangPref : 'en';
      const context = { client: { clientName: 'WEB', clientVersion, hl, gl: 'US' } };
      const headers = {
        'Content-Type': 'application/json',
        'X-Youtube-Client-Name': '1',
        'X-Youtube-Client-Version': clientVersion
      };
      if (visitorData) {
        context.client.visitorData = visitorData;
        headers['X-Goog-Visitor-Id'] = visitorData;
      }
      if (idToken) headers['X-Youtube-Identity-Token'] = idToken;

      const seenTokens = new Set();
      let emptyPages = 0;
      let payload = { context, params };
      const deadline = Date.now() + 90000;
      for (let page = 0; page < 200 && Date.now() < deadline; page++) {
        if (typeof shouldStop === 'function' && shouldStop()) break;
        let resp;
        try {
          resp = await fetch(
            'https://www.youtube.com/youtubei/v1/get_transcript?key=' + encodeURIComponent(apiKey) + '&prettyPrint=false',
            { method: 'POST', credentials: 'include', headers, body: JSON.stringify(payload) }
          );
        } catch (e) {
          break;
        }
        if (!resp.ok) break;
        let data;
        try {
          data = await resp.json();
        } catch (e) {
          break;
        }
        if (typeof shouldStop === 'function' && shouldStop()) break;
        const segments = [];
        collectNodes(data, 'transcriptSegmentRenderer', segments);
        let added = 0;
        for (const s of segments) {
          const runs = (s.snippet && s.snippet.runs) || [];
          const text = runs.map((r) => r.text || '').join('').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          const startMs = parseFloat(s.startMs || '0');
          const endMs = parseFloat(s.endMs || '0');
          if (!Number.isFinite(startMs)) continue;
          const key = Math.round(startMs) + '|' + Math.round(endMs) + '|' + text;
          if (seenCueKeys.has(key)) continue;
          seenCueKeys.add(key);
          cues.push({ start: startMs / 1000, end: endMs / 1000, text });
          added += 1;
        }
        emptyPages = added > 0 ? 0 : emptyPages + 1;
        if (emptyPages >= 2) break;
        const token = findContinuation(data, seenTokens);
        if (!token) break;
        seenTokens.add(token);
        payload = { context, continuation: token };
      }
    } catch (e) {
      // 保留已成功分页取回的片段
    }
    return cues;
  }

  function extractInnertube(html) {
    const apiKey = (html.match(/"INNERTUBE_API_KEY":"([^"]+)"/) || [])[1] || '';
    const visitorData = (html.match(/"visitorData":"([^"]+)"/) || [])[1] || '';
    const idToken = (html.match(/"ID_TOKEN":"([^"]+)"/) || [])[1] || '';
    let clientVersion = '2.20240101.00.00';
    const ctxIdx = html.indexOf('"INNERTUBE_CONTEXT"');
    if (ctxIdx >= 0) {
      const m = html.slice(ctxIdx, ctxIdx + 6000).match(/"clientVersion":"([^"]+)"/);
      if (m) clientVersion = m[1];
    }
    let params = '';
    const tpIdx = html.indexOf('getTranscriptEndpoint');
    if (tpIdx >= 0) {
      const m = html.slice(tpIdx, tpIdx + 2000).match(/"params":"([^"]+)"/);
      if (m) {
        try { params = decodeURIComponent(m[1]); } catch (e) { params = m[1]; }
      }
    }
    return { apiKey, visitorData, clientVersion, idToken, params };
  }

  function collectNodes(obj, key, out) {
    if (!obj || typeof obj !== 'object') return;
    if (Array.isArray(obj)) {
      for (const v of obj) collectNodes(v, key, out);
      return;
    }
    for (const k of Object.keys(obj)) {
      if (k === key) out.push(obj[k]);
      else collectNodes(obj[k], key, out);
    }
  }

  function findContinuation(data, excludeTokens) {
    const excluded = excludeTokens || new Set();
    const tokens = [];
    const lists = [];
    collectNodes(data, 'transcriptSegmentListRenderer', lists);
    for (const list of lists) {
      const conts = list.continuations || [];
      for (const c of conts) {
        const token =
          (c.nextContinuationData && c.nextContinuationData.continuation) ||
          (c.continuationCommand && c.continuationCommand.token);
        if (token) tokens.push(token);
      }
    }
    const cmds = [];
    for (const list of lists) collectNodes(list, 'continuationCommand', cmds);
    if (!cmds.length) {
      for (const key of ['transcriptRenderer', 'transcriptSearchPanelRenderer']) {
        const renderers = [];
        collectNodes(data, key, renderers);
        for (const renderer of renderers) collectNodes(renderer, 'continuationCommand', cmds);
      }
    }
    for (const c of cmds) if (c && c.token) tokens.push(c.token);
    for (const token of tokens) {
      if (token && !excluded.has(token)) return token;
    }
    return '';
  }

  /* ---------- Path 4: 驱动「显示转录稿」面板 ---------- */

  async function fetchViaPanel(shouldStop) {
    try {
      if (typeof shouldStop === 'function' && shouldStop()) return [];
      // 已开的面板直接抓
      let found = extractPanelCues();
      if (!found.length) {
        let btn = findShowTranscriptButton();
        if (!btn) {
          const more = findExpandDescriptionButton();
          if (more) {
            try { more.scrollIntoView({ block: 'center' }); } catch (e) {}
            more.click();
            await sleep(1500);
            if (typeof shouldStop === 'function' && shouldStop()) return [];
          }
          btn = findShowTranscriptButton();
        }
        if (!btn) return [];
        try { btn.scrollIntoView({ block: 'center' }); } catch (e) {}
        btn.click();
        const deadline = Date.now() + 20000;
        while (!found.length && Date.now() < deadline) {
          if (typeof shouldStop === 'function' && shouldStop()) return [];
          await sleep(400);
          found = extractPanelCues();
        }
      }
      if (found.length) found = await loadAllPanelCues(found, shouldStop);
      return found;
    } catch (e) {
      return [];
    } finally {
      closeTranscriptPanel();
    }
  }

  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function deepElements(root) {
    const out = [];
    const walk = (node) => {
      if (!node || node.nodeType !== 1) return;
      out.push(node);
      const kids = node.children;
      for (let i = 0; i < kids.length; i++) walk(kids[i]);
      if (node.shadowRoot) {
        const skids = node.shadowRoot.children;
        for (let i = 0; i < skids.length; i++) walk(skids[i]);
      }
    };
    walk(root);
    return out;
  }

  const TS_RE = /^\d{1,3}:\d{2}(?::\d{2})?$/;

  function parseTsText(t) {
    const parts = (t || '').trim().split(':').map((p) => parseInt(p, 10));
    if (!parts.length || parts.some((n) => Number.isNaN(n))) return null;
    let s = 0;
    for (const p of parts) s = s * 60 + p;
    return s;
  }

  function getTranscriptPanelRoots() {
    const panels = Array.from(document.querySelectorAll('ytd-engagement-panel-section-list-renderer'));
    if (!panels.length) return [];
    const matched = [];
    for (const panel of panels) {
      try {
        if (panel.hidden || (panel.getAttribute && panel.getAttribute('aria-hidden') === 'true')) continue;
        const visibility = (panel.getAttribute && panel.getAttribute('visibility')) || '';
        if (/HIDDEN|COLLAPSED/i.test(visibility)) continue;
        const rects = panel.getClientRects ? panel.getClientRects() : null;
        if (rects && rects.length === 0) continue;
        const targetId = (panel.getAttribute && (panel.getAttribute('target-id') || '')) || '';
        const label = (panel.getAttribute && (panel.getAttribute('aria-label') || '')) || '';
        const identity = (targetId + ' ' + label).trim();
        let isTranscript = /transcript|转写|转录|文字记录|文字起こし|대본/i.test(identity);
        const knownNonTranscriptPanel = /(?:comment|评论|留言|chat|聊天|related|相关|playlist|播放列表|suggest|推荐)/i.test(identity);
        if (!isTranscript && !knownNonTranscriptPanel) {
          isTranscript = deepElements(panel).some((el) => {
            const tag = (el.tagName || '').toUpperCase();
            return tag === 'YTD-TRANSCRIPT-SEGMENT-RENDERER' ||
              tag === 'TRANSCRIPT-SEGMENT-VIEW-MODEL' ||
              tag === 'YTD-TRANSCRIPT-RENDERER';
          });
        }
        if (isTranscript) {
          matched.push({ panel, expanded: /EXPANDED|VISIBLE/i.test(visibility) });
        }
      } catch (e) { /* best effort */ }
    }
    const expanded = matched.filter((item) => item.expanded);
    return (expanded.length ? expanded : matched).map((item) => item.panel);
  }

  // 只读转录稿面板内部的可滚动容器，绝不滚动扩展自己的右侧列表或其他页面区域。
  function findTranscriptScroller() {
    const panels = getTranscriptPanelRoots();
    if (!panels.length) return null;
    let best = null;
    let bestScore = -1;
    for (const root of panels) {
      if (!root) continue;
      for (const el of deepElements(root)) {
        try {
          if (el.id === 'dsh-stage' || (el.closest && el.closest('#dsh-stage'))) continue;
          if (el.clientHeight < 80 || el.scrollHeight <= el.clientHeight + 20) continue;
          const score = el.scrollHeight - el.clientHeight;
          if (score > bestScore) {
            best = el;
            bestScore = score;
          }
        } catch (e) { /* best effort */ }
      }
    }
    return best;
  }

  function clickTranscriptMore() {
    const panels = getTranscriptPanelRoots();
    for (const root of panels) {
      for (const el of deepElements(root)) {
        const tag = (el.tagName || '').toUpperCase();
        if (tag !== 'BUTTON' && tag !== 'TP-YT-PAPER-BUTTON' && tag !== 'YTD-BUTTON-RENDERER') continue;
        const text = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!/^(more|show more|load more|加载更多|显示更多|查看更多)$/i.test(text)) continue;
        if (el.offsetParent === null) continue;
        try {
          el.click();
          return true;
        } catch (e) { /* best effort */ }
      }
    }
    return false;
  }

  // 只从转录稿面板抓字幕段（经典 + 新版渲染器），按「开始时间 + 文本」去重，
  // 避免同一秒内的多条聊天字幕被误删，也避免旧/新面板重复节点造成重复字幕。
  function extractPanelCues() {
    const cues = [];
    const roots = getTranscriptPanelRoots();
    if (!roots.length) return [];
    const seen = new Set();
    const collect = (root) => {
      for (const el of deepElements(root)) {
        const tag = (el.tagName || '').toUpperCase();
        if (tag === 'YTD-TRANSCRIPT-SEGMENT-RENDERER') {
          if (seen.has(el)) continue;
          seen.add(el);
          const tsEl = el.querySelector('.segment-timestamp');
          const start = parseTsText(tsEl ? tsEl.textContent : '');
          if (start == null) continue;
          const clone = el.cloneNode(true);
          const cTs = clone.querySelector('.segment-timestamp');
          if (cTs) cTs.remove();
          const text = (clone.textContent || '').replace(/\s+/g, ' ').trim();
          if (text) cues.push({ start, end: start, text });
        } else if (tag === 'TRANSCRIPT-SEGMENT-VIEW-MODEL') {
          if (seen.has(el)) continue;
          seen.add(el);
          const tsEl = el.querySelector('.ytwTranscriptSegmentViewModelTimestamp');
          const start = parseTsText(tsEl ? tsEl.textContent : '');
          if (start == null) continue;
          const capEl = el.querySelector('span[role="text"]') || el.querySelector('.ytAttributedStringHost');
          const text = capEl ? (capEl.textContent || '').replace(/\s+/g, ' ').trim() : '';
          if (text && !TS_RE.test(text)) cues.push({ start, end: start, text });
        }
      }
    };
    for (const root of roots) collect(root);
    const byKey = new Map();
    for (const c of cues) {
      if (!c || !c.text) continue;
      const key = Math.round(c.start * 1000) + '|' + c.text;
      const prev = byKey.get(key);
      if (!prev || c.text.length > prev.text.length) byKey.set(key, c);
    }
    return Array.from(byKey.values()).sort((a, b) => a.start - b.start);
  }

  async function loadAllPanelCues(cues, shouldStop) {
    const byKey = new Map();
    const merge = (list) => {
      let added = 0;
      for (const c of (list || [])) {
        if (!c || !c.text) continue;
        const key = Math.round(c.start * 1000) + '|' + c.text;
        const prev = byKey.get(key);
        if (!prev) {
          byKey.set(key, c);
          added += 1;
        } else if (c.text.length > prev.text.length) {
          byKey.set(key, c);
        }
      }
      return added;
    };
    merge(cues);
    // 虚拟列表/懒加载：持续滚动转录稿面板自身到底部，累积每一批新字幕。
    let idleRounds = 0;
    const startedAt = Date.now();
    const maxDurationMs = 90000;
    for (let round = 0; round < 400 && idleRounds < 2 && Date.now() - startedAt < maxDurationMs; round++) {
      if (typeof shouldStop === 'function' && shouldStop()) break;
      const scroller = findTranscriptScroller();
      if (!scroller) break;
      const beforeCount = byKey.size;
      const beforeHeight = scroller.scrollHeight;
      try {
        const prevScrollTop = scroller.scrollTop;
        scroller.scrollTop = scroller.scrollHeight;
        const isRealElement = typeof Element !== 'undefined' && scroller instanceof Element;
        if (!isRealElement || scroller.scrollTop === prevScrollTop) {
          scroller.dispatchEvent(new Event('scroll'));
        }
      } catch (e) { break; }
      let grew = false;
      let pageAdvanced = false;
      for (let poll = 0; poll < 6; poll++) {
        await sleep(250);
        if (typeof shouldStop === 'function' && shouldStop()) break;
        if (merge(extractPanelCues()) > 0) {
          grew = true;
          break;
        }
        if (poll === 3) clickTranscriptMore();
        const nowScroller = findTranscriptScroller();
        if (nowScroller && nowScroller.scrollHeight > beforeHeight + 20) pageAdvanced = true;
        if (Date.now() - startedAt >= maxDurationMs) break;
      }
      if (typeof shouldStop === 'function' && shouldStop()) break;
      if (grew || byKey.size > beforeCount) idleRounds = 0;
      else if (pageAdvanced && idleRounds === 0) idleRounds = 1;
      else idleRounds += 1;
    }
    return Array.from(byKey.values()).sort((a, b) => a.start - b.start);
  }

  const TRANSCRIPT_LABELS =
    /^(show transcript|transcript|显示转录稿|显示转写文稿|查看转录稿|查看转写文稿|转写文稿|转录文稿|内容转文字|查看文字记录|显示文字记录|文字记录|文字起こしを表示|文字起こし|대본 보기|자막 보기)$/i;

  function findShowTranscriptButton() {
    const els = Array.from(document.querySelectorAll('button, a, tp-yt-paper-button, ytd-button-renderer'));
    const isMatch = (b) => {
      const t = (b.textContent || '').replace(/\s+/g, ' ').trim();
      if (TRANSCRIPT_LABELS.test(t)) return true;
      const al = b.getAttribute && b.getAttribute('aria-label');
      return !!al && /transcript|转写|转录|文字记录/i.test(al);
    };
    const visible = els.filter((b) => isMatch(b) && b.offsetParent !== null);
    const el = visible[0] || els.find(isMatch) || null;
    if (el && /-/.test(el.tagName || '') && !/^button$/i.test(el.tagName)) {
      const inner = el.querySelector('button, a');
      if (inner) return inner;
    }
    return el;
  }

  function findExpandDescriptionButton() {
    const expander = document.querySelector('ytd-text-inline-expander');
    const byId = expander && expander.querySelector('#expand');
    if (byId) return byId;
    return (
      Array.from(document.querySelectorAll('tp-yt-paper-button, button')).find((b) =>
        /^\s*(\.\.\.|…)?\s*(more|更多|展开)\s*$/i.test(b.textContent || '')
      ) || null
    );
  }

  function closeTranscriptPanel() {
    try {
      const closeBtn = document.querySelector(
        '[aria-label="Close transcript"], [aria-label="关闭转录稿"], [aria-label="关闭转写文稿"], ' +
        'ytd-engagement-panel-section-list-renderer[target-id*="transcript" i] [aria-label="Close"], ' +
        'ytd-engagement-panel-section-list-renderer[target-id*="transcript" i] [aria-label*="关闭"]'
      );
      if (closeBtn) closeBtn.click();
      const less = Array.from(document.querySelectorAll('tp-yt-paper-button, button')).find(
        (b) => /^\s*(show less|收起|显示较少内容)\s*$/i.test(b.textContent || '') && b.offsetParent !== null
      );
      if (less) less.click();
    } catch (e) { /* best effort */ }
  }

  /* ---------- ytInitialPlayerResponse 解析 ---------- */

  function extractPlayerResponse(html) {
    const marker = 'ytInitialPlayerResponse';
    let idx = html.indexOf(marker + ' = ');
    if (idx < 0) idx = html.indexOf(marker + '=');
    if (idx < 0) return null;
    const brace = html.indexOf('{', idx);
    if (brace < 0) return null;
    let depth = 0, end = -1, inStr = false, esc = false;
    for (let k = brace; k < html.length; k++) {
      const ch = html[k];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') { depth--; if (depth === 0) { end = k; break; } }
    }
    if (end < 0) return null;
    try { return JSON.parse(html.slice(brace, end + 1)); } catch (e) { return null; }
  }

  /* ---------------- 句子合并 ---------------- */
  function hashText(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(36);
  }

  function normalizeCueText(text) {
    return String(text || '').replace(/\s+/g, ' ').trim();
  }

  function dedupeCues(list) {
    const byKey = new Map();
    for (const c of (list || [])) {
      if (!c || !Number.isFinite(c.start) || c.start < 0) continue;
      const text = normalizeCueText(c.text);
      if (!text) continue;
      const end = Number.isFinite(c.end) && c.end > c.start ? c.end : c.start;
      const key = Math.round(c.start * 1000) + '|' + text;
      const prev = byKey.get(key);
      const nextHasWords = Array.isArray(c.words) && c.words.length > 0;
      const prevHasWords = !!(prev && Array.isArray(prev.words) && prev.words.length > 0);
      if (!prev || (nextHasWords && !prevHasWords) || (nextHasWords === prevHasWords && end > prev.end)) {
        byKey.set(key, Object.assign({}, c, { start: c.start, end, text }));
      }
    }
    return Array.from(byKey.values());
  }

  function normalizeCues(list) {
    const out = dedupeCues(list);
    out.sort((a, b) => (a.start - b.start) || (a.end - b.end));
    for (let i = 0; i < out.length; i++) {
      if (out[i].end > out[i].start) continue;
      let nextStart = null;
      for (let j = i + 1; j < out.length; j++) {
        if (out[j].start > out[i].start + 0.001) {
          nextStart = out[j].start;
          break;
        }
      }
      const delta = nextStart != null ? nextStart - out[i].start : 3;
      out[i].end = out[i].start + Math.min(15, Math.max(0.8, delta));
    }
    return out;
  }

  function cuesLastStart(list) {
    let last = 0;
    for (const c of (list || [])) {
      if (c && Number.isFinite(c.start) && c.start > last) last = c.start;
    }
    return last;
  }

  function coverageGapTolerance(duration) {
    if (Number.isFinite(duration) && duration > 0) {
      return Math.max(180, Math.min(600, duration * 0.15));
    }
    return 180;
  }

  function isCueCoverageIncomplete(list) {
    if (!list || !list.length) return true;
    const v = videoEl();
    const dur = v && Number.isFinite(v.duration) ? v.duration : (v && v.duration === Infinity ? Infinity : NaN);
    const current = v && Number.isFinite(v.currentTime) ? v.currentTime : 0;
    const last = cuesLastStart(list);
    const tolerance = coverageGapTolerance(dur);
    if (dur === Infinity) return current > 0 && current - last > tolerance;
    if (!(dur > 0)) return true;
    if (dur - last > tolerance) return true;
    if (current > 0 && current - last > tolerance) return true;
    return false;
  }

  function candidateIsBetter(next, current) {
    if (!next || !next.length) return false;
    if (!current || !current.length) return true;
    const nextLast = cuesLastStart(next);
    const curLast = cuesLastStart(current);
    if (nextLast > curLast + 1) return true;
    if (Math.abs(nextLast - curLast) <= 1) return next.length > current.length;
    return false;
  }

  function looksLikeChatCues(list) {
    const sample = (list || []).slice(0, 100).filter((c) => c && c.text);
    if (sample.length < 5) return false;
    let chatLike = 0;
    let chatSignals = 0;
    let repeatedStarts = 0;
    const prefixes = new Set();
    const starts = new Set();
    for (const c of sample) {
      const text = String(c.text).trim();
      const startKey = Math.round((Number(c.start) || 0) * 1000);
      if (starts.has(startKey)) repeatedStarts += 1;
      else starts.add(startKey);
      if (text.length < 220) {
        const m = text.match(/^([^:：]{1,40})[:：]\s+\S/);
        if (m) {
          chatLike += 1;
          prefixes.add(m[1].trim().toLowerCase());
        }
      }
      if (/gifted\s+(?:a\s+)?(?:tier|sub|membership)|subscriber|bits|cheer|raid|赠送.{0,12}(?:会员|订阅|舰长|礼物)/i.test(text)) {
        chatSignals += 1;
      }
    }
    const ratio = chatLike / sample.length;
    const structural = (ratio >= 0.65 && prefixes.size >= 4) ||
      (ratio >= 0.8 && repeatedStarts >= 2);
    const giftStructure = chatSignals >= 2 && (ratio >= 0.25 || repeatedStarts >= 2);
    return structural || giftStructure;
  }

  function cuesFromJson3(data) {
    return ((data && data.events) || [])
      .map((e) => {
        const cueStart = (e.tStartMs || 0) / 1000;
        const cueEnd = ((e.tStartMs || 0) + (e.dDurationMs || 0)) / 1000;
        const rawSegs = [];
        for (const sg of (e.segs || [])) {
          const text = String(sg.utf8 || '').replace(/\s+/g, ' ').trim();
          if (!text) continue;
          const start = cueStart + (sg.tOffsetMs || 0) / 1000;
          const segDur = (sg.dDurationMs || 0) / 1000;
          const prev = rawSegs[rawSegs.length - 1];
          if (prev && prev.text === text && Math.abs(prev.start - start) < 0.001) continue;
          rawSegs.push({
            text,
            start,
            explicitEnd: segDur > 0 ? start + segDur : 0
          });
        }
        const words = [];
        for (let i = 0; i < rawSegs.length; i++) {
          const seg = rawSegs[i];
          const nextStart = i + 1 < rawSegs.length ? rawSegs[i + 1].start : cueEnd;
          const segEndRaw = seg.explicitEnd > seg.start ? seg.explicitEnd : nextStart;
          const segEnd = nextStart > seg.start
            ? Math.min(segEndRaw, nextStart)
            : (segEndRaw > seg.start ? segEndRaw : cueEnd);
          const parts = seg.text.split(/\s+/).filter(Boolean);
          if (parts.length <= 1) {
            words.push({
              text: seg.text,
              start: seg.start,
              end: segEnd > seg.start ? segEnd : Math.max(cueEnd, seg.start + 0.04)
            });
          } else {
            const span = Math.max(0.04 * parts.length, segEnd - seg.start);
            const weights = parts.map((part) => Math.max(1, part.length));
            const totalWeight = weights.reduce((sum, val) => sum + val, 0) || parts.length;
            let cursor = seg.start;
            for (let j = 0; j < parts.length; j++) {
              const wEnd = j === parts.length - 1
                ? Math.max(cursor + 0.04, seg.start + span)
                : cursor + span * weights[j] / totalWeight;
              words.push({ text: parts[j], start: cursor, end: wEnd });
              cursor = wEnd;
            }
          }
        }
        return {
          start: cueStart,
          end: cueEnd,
          text: words.map((w) => w.text).join(' '),
          words
        };
      })
      .filter((c) => c.text && c.text.trim());
  }

  function estimateWords(cue) {
    const tokens = String(cue.text || '').split(/\s+/).filter(Boolean);
    const duration = Math.max(0.04, cue.end - cue.start);
    const weights = tokens.map((t) => Math.max(1, t.length));
    const total = weights.reduce((sum, n) => sum + n, 0) || tokens.length || 1;
    let cursor = cue.start;
    return tokens.map((text, i) => {
      const span = duration * weights[i] / total;
      const word = { text, start: cursor, end: cursor + span };
      cursor = word.end;
      return word;
    });
  }

  function computeSentences() {
    const out = [];
    let cur = null;
    const END_PUNCT = /[.!?。！？…]$/;
    for (const c of cues) {
      const text = (c.text || '').trim();
      if (!text) continue;
      if (!cur) {
        cur = { start: c.start, end: c.end, text, words: Array.isArray(c.words) && c.words.length ? c.words.slice() : estimateWords(c) };
      } else {
        const gap = c.start - cur.end;
        const combinedLen = (cur.text + ' ' + text).length;
        if (gap <= 0.65 && !END_PUNCT.test(cur.text) && combinedLen <= 125) {
          cur.text = (cur.text + ' ' + text).replace(/\s+/g, ' ').trim();
          cur.end = c.end;
          const nextWords = Array.isArray(c.words) && c.words.length ? c.words : estimateWords(c);
          cur.words = cur.words.concat(nextWords);
        } else {
          out.push(cur);
          cur = { start: c.start, end: c.end, text, words: Array.isArray(c.words) && c.words.length ? c.words.slice() : estimateWords(c) };
        }
      }
    }
    if (cur && cur.text) out.push(cur);
    sentences = out.map((s, i) => {
      const wordCount = s.text.split(/\s+/).filter(Boolean).length;
      const words = s.words.slice(0, wordCount);
      while (words.length < wordCount) {
        const last = words[words.length - 1];
        words.push({ text: '', start: last ? last.end : s.start, end: last ? last.end + 0.05 : s.end });
      }
      return {
        start: s.start,
        end: s.end,
        text: s.text,
        words,
        key: cachePrefix(currentVideoId) + i + ':' + hashText(s.text)
      };
    });
  }
})();
