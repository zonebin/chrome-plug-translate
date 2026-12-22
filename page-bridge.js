// page-bridge.js — 注入主世界（MAIN world）。
// 字幕拦截方案：
//   1. hook XMLHttpRequest.prototype.open 记录 /api/timedtext 请求
//   2. hook XHR onload 缓存播放器自己拉到的 json3 字幕响应（timedtextRaw）
//   3. 提供 toggleSubtitles() nudge：让 YouTube 播放器自己请求字幕
//   4. 通过 postMessage 与 content script（isolated world）互通
(function () {
  'use strict';
  if (window.__dshYTBridge) return;
  window.__dshYTBridge = true;

  // ------- 播放器响应读取 -------
  function getPlayerResponse() {
    try {
      const el = document.querySelector('#movie_player');
      if (el && el.getPlayerResponse) {
        const pr = el.getPlayerResponse();
        if (pr && pr.captions) return pr;
      }
    } catch (e) {}
    try {
      const flexy = document.querySelector('ytd-watch-flexy');
      if (flexy && flexy.playerData && flexy.playerData.captions) return flexy.playerData;
      if (flexy && flexy.playerResponse && flexy.playerResponse.captions) return flexy.playerResponse;
    } catch (e) {}
    try {
      if (window.ytInitialPlayerResponse && window.ytInitialPlayerResponse.captions) {
        return window.ytInitialPlayerResponse;
      }
    } catch (e) {}
    return null;
  }

  function currentVideoId() {
    try {
      const u = new URL(location.href);
      if (u.pathname.startsWith('/watch')) return u.searchParams.get('v');
      if (u.pathname.startsWith('/shorts/') || u.pathname.startsWith('/embed/')) {
        return u.pathname.split('/')[2] || null;
      }
    } catch (e) {}
    return null;
  }

  // ------- 轨道列表 -------
  function extractTracks() {
    const pr = getPlayerResponse();
    const result = { tracks: [], title: '' };
    if (!pr) return result;
    try {
      result.title = (pr.videoDetails && pr.videoDetails.title) || '';
      const list = (pr.captions.playerCaptionsTracklistRenderer || {}).captionTracks || [];
      for (const t of list) {
        result.tracks.push({
          baseUrl: t.baseUrl || '',
          name: (t.name && (t.name.simpleText || (t.name.runs || []).map(r => r.text).join(''))) || '',
          vssId: t.vssId || '',
          languageCode: t.languageCode || '',
          kind: t.kind || '',
          trackName: t.trackName || '',
          tlang: t.tlang || ''
        });
      }
    } catch (e) {}
    return result;
  }

  // ------- XHR hook（字幕拦截核心）-------
  const MAX_TIMEDTEXT_BODY = 32 * 1024 * 1024;
  const MAX_TIMEDTEXT_CACHE = 64 * 1024 * 1024;
  const MAX_TIMEDTEXT_ENTRIES = 8;
  const timedtextRaw = {};    // responseURL -> json3 文本（最多 8 条 / 64 MB）
  const timedtextInflight = new Map(); // responseURL -> 时间戳
  const recentPots = new Map(); // videoId -> { pot, potc, ts }
  const rejectedURLs = new Set();

  function rememberTimedtextPot(rawUrl) {
    try {
      const u = new URL(rawUrl);
      const pot = u.searchParams.get('pot');
      if (!pot) return;
      const vid = u.searchParams.get('v') || currentVideoId() || '';
      recentPots.delete(vid);
      recentPots.set(vid, {
        pot,
        potc: u.searchParams.get('potc') || '',
        ts: Date.now()
      });
      while (recentPots.size > 12) {
        const oldest = recentPots.keys().next().value;
        if (!oldest) break;
        recentPots.delete(oldest);
      }
    } catch (e) {}
  }

  function rememberTimedtext(url, body) {
    if (Object.prototype.hasOwnProperty.call(timedtextRaw, url)) delete timedtextRaw[url];
    timedtextRaw[url] = body;
    const keys = Object.keys(timedtextRaw);
    let total = keys.reduce((sum, key) => sum + (timedtextRaw[key] ? timedtextRaw[key].length : 0), 0);
    while (keys.length > MAX_TIMEDTEXT_ENTRIES || total > MAX_TIMEDTEXT_CACHE) {
      const oldest = keys.shift();
      if (!oldest) break;
      const removed = timedtextRaw[oldest] || '';
      delete timedtextRaw[oldest];
      total -= removed.length;
    }
  }

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    const a = String(url);
    if (/api\/timedtext/.test(a)) {
      const full = /^https?:/.test(a) ? a : location.origin + a;
      timedtextInflight.set(full, Date.now());
      rememberTimedtextPot(full);
      this.addEventListener('loadend', () => timedtextInflight.delete(full), { once: true });
    }
    return origOpen.apply(this, [method, url]);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (this.__dshTimedTextWired) return origSend.apply(this, arguments);
    // 给所有 XHR 挂 load 监听（仅 timedtext 生效）
    const self = this;
    const origOnLoadProp = Object.getOwnPropertyDescriptor(XMLHttpRequest.prototype, 'onload');
    this.addEventListener('load', function (ev) {
      try {
        const url = ev.currentTarget.responseURL || '';
        if (url.indexOf('/api/timedtext') < 0) return;
        const u = new URL(url);
        const vid = u.searchParams.get('v');
        if (vid) {
          bridgeState.contextURLs[vid] = bridgeState.contextURLs[vid] || [];
          if (bridgeState.contextURLs[vid][0] !== url) bridgeState.contextURLs[vid].unshift(url);
        }
        if (u.searchParams.get('fmt') === 'json3') {
          let body = '';
          try {
            body = typeof self.response === 'string' ? self.response
              : self.response ? JSON.stringify(self.response)
              : self.responseText || '';
          } catch (e) {}
          if (body && body.length <= MAX_TIMEDTEXT_BODY && /^\s*\{/.test(body) && body.indexOf('"events"') >= 0) {
            rememberTimedtext(url, body);
            notifySubtitlesReady(url);
          } else if (body && body.length > MAX_TIMEDTEXT_BODY) {
            rejectedURLs.add(url);
            window.postMessage({ __dshYTRejected: { url, reason: 'too_large' } }, '*');
          } else if (!body) {
            // 空响应：YouTube 拒绝了这次请求
            rejectedURLs.add(url);
            window.postMessage({ __dshYTRejected: { url } }, '*');
          }
        }
      } catch (e) {}
    });
    this.__dshTimedTextWired = true;
    return origSend.apply(this, arguments);
  };

  function notifySubtitlesReady(url) {
    window.postMessage({ __dshYTSubtitleLoaded: { url } }, '*');
  }

  const bridgeState = { contextURLs: {} };

  // ------- 从拦截缓存查字幕 -------
  function findIntercepted(targetUrl) {
    try {
      const u = new URL(targetUrl);
      const vid = u.searchParams.get('v') || currentVideoId();
      const lang = u.searchParams.get('lang') || '';
      const kind = u.searchParams.get('kind') || '';
      const tlang = u.searchParams.get('tlang') || '';
      const candidates = bridgeState.contextURLs[vid] || [];
      for (const cu of candidates) {
        const raw = timedtextRaw[cu];
        if (!raw) continue;
        try {
          const c = new URL(cu);
          if (c.searchParams.get('fmt') !== 'json3') continue;
          if ((c.searchParams.get('lang') || '') !== lang) continue;
          if ((c.searchParams.get('kind') || '') !== kind) continue;
          if ((c.searchParams.get('tlang') || '') !== tlang) continue;
          return JSON.parse(raw);
        } catch (e) {}
      }
    } catch (e) {}
    return null;
  }

  function trackKeyFromParams(params) {
    return [
      params.get('v') || currentVideoId() || '',
      params.get('lang') || '',
      params.get('kind') || '',
      params.get('tlang') || ''
    ].join('|');
  }

  function trackMetadataForURL(url, tracks) {
    try {
      const targetURL = new URL(url);
      const targetKey = trackKeyFromParams(targetURL.searchParams);
      const volatile = new Set(['fmt', 'pot', 'potc', 'expire', 'ip', 'ipbits', 'signature', 'sparams', 'c', 'hl', 'xorb', 'rn']);
      let bestTrack = null;
      let bestScore = -1;
      let tied = false;
      for (const track of tracks || []) {
        if (!track || !track.baseUrl) continue;
        const candidateURL = new URL(track.baseUrl, location.origin);
        if (trackKeyFromParams(candidateURL.searchParams) !== targetKey) continue;
        let score = 0;
        for (const [key, value] of candidateURL.searchParams) {
          if (!volatile.has(key) && targetURL.searchParams.get(key) === value) score += 1;
        }
        if (score > bestScore) {
          bestTrack = track;
          bestScore = score;
          tied = false;
        } else if (score === bestScore) {
          tied = true;
        }
      }
      return tied ? null : bestTrack;
    } catch (e) {}
    return null;
  }

  // 供 content script 拉取当前视频的拦截缓存（带轨道元数据）
  function dumpIntercepted(videoId) {
    const out = [];
    const wantedVideoId = videoId || currentVideoId();
    let tracks = [];
    try { tracks = extractTracks().tracks || []; } catch (e) {}
    for (const url in timedtextRaw) {
      try {
        const u = new URL(url);
        const vid = u.searchParams.get('v');
        if (wantedVideoId && vid !== wantedVideoId) continue;
        const meta = trackMetadataForURL(url, tracks);
        out.push({
          url,
          v: vid,
          lang: u.searchParams.get('lang') || '',
          kind: u.searchParams.get('kind') || '',
          tlang: u.searchParams.get('tlang') || '',
          name: meta ? meta.name || '' : '',
          vssId: meta ? meta.vssId || '' : '',
          languageCode: meta ? meta.languageCode || '' : '',
          raw: timedtextRaw[url]
        });
      } catch (e) {}
    }
    return out;
  }

  // 从最近 inflight URL 借 POT token
  function borrowPot(targetUrl) {
    try {
      const u = new URL(targetUrl);
      const vid = u.searchParams.get('v') || currentVideoId() || '';
      const recent = recentPots.get(vid);
      if (recent && Date.now() - recent.ts <= 120000) {
        u.searchParams.set('pot', recent.pot);
        if (recent.potc) u.searchParams.set('potc', recent.potc);
        return u.toString();
      }
      for (const [inf, ts] of timedtextInflight) {
        if (Date.now() - ts > 120000) continue;
        try {
          const c = new URL(inf);
          if (c.searchParams.get('pot')) {
            u.searchParams.set('pot', c.searchParams.get('pot'));
            const potc = c.searchParams.get('potc');
            if (potc) u.searchParams.set('potc', potc);
            return u.toString();
          }
        } catch (e) {}
      }
    } catch (e) {}
    return targetUrl;
  }

  // ------- nudge：调用播放器的 toggleSubtitles 请求字幕 -------
  function nudgePlayer() {
    // 优先检查 CC 按钮当前状态
    try {
      const btn = document.querySelector('.ytp-subtitles-button');
      if (btn) {
        const pressed = btn.getAttribute('aria-pressed') === 'true';
        if (!pressed) {
          // 未开：直接点开，播放器会发起 timedtext 请求
          btn.click();
          return { ok: true, via: 'cc-button' };
        }
        // 已开：先关再开，强制播放器重新拉取字幕（这样才能被 XHR hook 拦截到）
        btn.click();
        setTimeout(() => { try { btn.click(); } catch (e) {} }, 400);
        return { ok: true, via: 'cc-button-retrigger' };
      }
    } catch (e) {}
    // 兜底：调用播放器 toggleSubtitles
    try {
      const el = document.querySelector('#movie_player');
      if (el && el.toggleSubtitles) {
        el.toggleSubtitles();
        return { ok: true, via: 'toggleSubtitles' };
      }
    } catch (e) {}
    return { ok: false };
  }

  function ensureSubtitlesOn() {
    // 确保播放器 CC 是开着的（只开不关）
    try {
      const btn = document.querySelector('.ytp-subtitles-button');
      if (btn && btn.getAttribute('aria-pressed') !== 'true') {
        btn.click();
        return true;
      }
    } catch (e) {}
    return false;
  }

  // ------- 消息接口 -------
  function isSafeString(v, maxLen) {
    return typeof v === 'string' && v.length <= maxLen;
  }

  window.addEventListener('message', function (ev) {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || typeof d !== 'object' || typeof d.__dshYTRequest !== 'string') return;
    const type = d.__dshYTRequest;
    const videoId = isSafeString(d.videoId, 64) ? d.videoId : null;
    const reqUrl = isSafeString(d.url, 4096) ? d.url : '';

    if (type === 'captions') {
      const r = extractTracks();
      const vid = currentVideoId();
      window.postMessage({
        __dshYTCaptions: { videoId: vid, tracks: r.tracks, title: r.title }
      }, '*');
    } else if (type === 'findIntercepted') {
      if (!reqUrl) return;
      const j = findIntercepted(reqUrl);
      window.postMessage({
        __dshYTFindResult: { url: reqUrl, videoId, found: !!j, corpus: j || null }
      }, '*');
    } else if (type === 'dumpIntercepted') {
      const dump = dumpIntercepted(videoId);
      window.postMessage({
        __dshYTDump: { videoId, items: dump }
      }, '*');
    } else if (type === 'borrowPot') {
      if (!reqUrl) return;
      const url = borrowPot(reqUrl);
      window.postMessage({
        __dshYTPot: { videoId, url }
      }, '*');
    } else if (type === 'nudge') {
      const r = nudgePlayer();
      window.postMessage({
        __dshYTNudge: { videoId, result: r }
      }, '*');
    } else if (type === 'ensureSubtitlesOn') {
      const ok = ensureSubtitlesOn();
      window.postMessage({
        __dshYTEnsure: { videoId, ok }
      }, '*');
    }
  });

  // 就绪通知
  window.postMessage({ __dshYTBridgeReady: true }, '*');
})();
