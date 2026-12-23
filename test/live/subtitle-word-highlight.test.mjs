import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');
const overlayCss = fs.readFileSync(path.join(root, 'overlay.css'), 'utf8');

function extractSlice(startMarker, endMarker) {
  const start = contentSrc.indexOf(startMarker);
  const end = contentSrc.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not locate slice: ${startMarker} .. ${endMarker}`);
  return contentSrc.slice(start, end);
}

function makeFakeClassList() {
  const set = new Set();
  return {
    add(...names) { names.forEach((n) => set.add(n)); },
    remove(...names) { names.forEach((n) => set.delete(n)); },
    contains(name) { return set.has(name); },
    toggle(name, force) {
      const next = force === undefined ? !set.has(name) : Boolean(force);
      if (next) set.add(name);
      else set.delete(name);
      return next;
    },
    values() { return [...set]; }
  };
}

function makeFakeWordEl() {
  const vars = new Map();
  const events = [];
  const classList = makeFakeClassList();
  const origRemove = classList.remove.bind(classList);
  const origAdd = classList.add.bind(classList);
  classList.remove = (...names) => {
    if (names.includes('active-current')) events.push('remove-active-current');
    origRemove(...names);
  };
  classList.add = (...names) => {
    if (names.includes('active-current')) events.push('add-active-current');
    origAdd(...names);
  };
  return {
    classList,
    vars,
    events,
    get offsetWidth() {
      events.push('reflow');
      return 42;
    },
    style: {
      setProperty(name, value) {
        events.push(`set:${name}:${value}`);
        vars.set(name, value);
      },
      removeProperty(name) {
        vars.delete(name);
      }
    }
  };
}

function loadWordHelpers() {
  const snippet = extractSlice('function resetWordHighlightState()', 'function updateBottom(idx)');
  const ctx = vm.createContext({
    lastWordIdx: -1,
    lastWordRate: 1,
    lastWordPaused: false,
    lastWordSyncTime: -1,
    lastWordSyncPerf: 0,
    Math,
    Number,
    Array
  });
  vm.runInContext(snippet, ctx, { filename: 'content-word-helpers.js' });
  return ctx;
}

function loadJson3Helper() {
  const snippet = extractSlice('function cuesFromJson3(data)', 'function estimateWords(cue)');
  const ctx = vm.createContext({ Math });
  vm.runInContext(snippet, ctx, { filename: 'content-json3.js' });
  return ctx.cuesFromJson3;
}

function loadUpdateWordHighlight({ video, wordEls, wordTimes, nowRef }) {
  const snippet = extractSlice('function updateWordHighlight(s, t)', 'function clearHighlight()');
  const ctx = vm.createContext({
    videoEl: () => video,
    wordEls,
    wordTimes,
    lastWordIdx: -1,
    lastWordRate: 1,
    lastWordPaused: false,
    lastWordSyncTime: -1,
    lastWordSyncPerf: 0,
    performance: { now: () => nowRef.value },
    Math,
    Number,
    Date
  });
  vm.runInContext(snippet, ctx, { filename: 'content-word-highlight.js' });
  return ctx;
}

test('cuesFromJson3 creates non-overlapping monotonic word timings when dDurationMs is missing', () => {
  const cuesFromJson3 = loadJson3Helper();
  const cues = cuesFromJson3({
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 2400,
        segs: [
          { utf8: 'Hello', tOffsetMs: 0 },
          { utf8: ' world', tOffsetMs: 500 },
          { utf8: ' from YouTube', tOffsetMs: 1100 }
        ]
      }
    ]
  });

  assert.equal(cues.length, 1);
  const words = cues[0].words;
  assert.deepEqual(
    Array.from(words, (w) => w.text),
    ['Hello', 'world', 'from', 'YouTube']
  );
  assert.equal(words[0].start, 1);
  assert.equal(words[0].end, 1.5);
  assert.equal(words[1].start, 1.5);
  assert.equal(words[1].end, 2.1);
  for (let i = 0; i < words.length; i++) {
    assert.ok(words[i].end > words[i].start);
    if (i + 1 < words.length) {
      assert.ok(words[i].end <= words[i + 1].start + 1e-6);
    }
  }
});

test('splitCaptionTokens and normalizeWordTimings preserve English and CJK text monotonically', () => {
  const helpers = loadWordHelpers();

  const en = helpers.splitCaptionTokens('Hello smooth captions.');
  assert.equal(en.joiner, ' ');
  assert.deepEqual(Array.from(en.tokens), ['Hello', 'smooth', 'captions.']);

  const zh = helpers.splitCaptionTokens('今天天气真不错。');
  assert.equal(zh.joiner, '');
  assert.equal(zh.tokens.join(''), '今天天气真不错。');

  const timings = helpers.normalizeWordTimings(
    [
      { text: 'Hello', start: 0, end: 5 },
      { text: 'smooth', start: 0.4, end: 5 },
      { text: 'captions.', start: 1.0, end: 2.0 }
    ],
    en.tokens,
    0,
    2
  );
  assert.equal(timings.length, 3);
  assert.ok(Math.abs(timings[0].end - 0.4) < 1e-6);
  assert.ok(Math.abs(timings[1].end - 1.0) < 1e-6);
  assert.ok(Math.abs(timings[2].end - 2.0) < 1e-6);
});

test('updateWordHighlight scales CSS sweep by playbackRate and avoids jitter on steady ticks', () => {
  const video = { playbackRate: 2, paused: false };
  const nowRef = { value: 1000 };
  const wordEls = [makeFakeWordEl(), makeFakeWordEl(), makeFakeWordEl()];
  const wordTimes = [
    { start: 0, end: 1 },
    { start: 1, end: 2 },
    { start: 2, end: 3 }
  ];
  const ctx = loadUpdateWordHighlight({ video, wordEls, wordTimes, nowRef });

  ctx.updateWordHighlight({}, 1.25);
  assert.equal(wordEls[0].classList.contains('played'), true);
  assert.equal(wordEls[1].classList.contains('active-current'), true);
  assert.equal(wordEls[2].classList.contains('played'), false);
  assert.equal(wordEls[1].vars.get('--dsh-word-dur'), '500ms');
  assert.equal(wordEls[1].vars.get('--dsh-word-delay'), '-125ms');

  const prevEvents = wordEls[1].events.length;
  nowRef.value = 1050;
  ctx.updateWordHighlight({}, 1.35);
  assert.equal(wordEls[1].events.length, prevEvents);

  video.playbackRate = 1;
  nowRef.value = 1100;
  ctx.updateWordHighlight({}, 1.45);
  assert.equal(wordEls[1].vars.get('--dsh-word-dur'), '1000ms');
  assert.equal(wordEls[1].vars.get('--dsh-word-delay'), '-450ms');
  assert.ok(wordEls[1].events.includes('remove-active-current'));
  assert.ok(wordEls[1].events.includes('reflow'));
  assert.ok(wordEls[1].events.includes('add-active-current'));
});

test('learning mode reuses the classic caption highlight palette and animation', () => {
  assert.match(overlayCss, /@keyframes\s+dshWordFill/);
  assert.match(overlayCss, /\.dsh-cap-original\s+\.dsh-word\.active-current::after/);
  assert.match(overlayCss, /content:\s*attr\(data-follow\)/);
  assert.match(overlayCss, /background-clip:\s*text/);
  assert.match(overlayCss, /animation-play-state:\s*paused/);
  assert.match(
    overlayCss,
    /\.dsh-cap-original\s*\{[^}]*--dsh-cap-base:\s*rgba\(255,\s*255,\s*255,\s*0\.72\);[^}]*--dsh-cap-hl:\s*#ffc862;/s
  );
  assert.doesNotMatch(overlayCss, /#dsh-stage\.(?:legacy|learning)\s+\.dsh-cap-original/);
  assert.doesNotMatch(
    overlayCss,
    /#dsh-bottom-captions\.video-overlay\s+\.dsh-cap-original\s*\{[^}]*--dsh-cap-(?:base|hl):/s
  );
  assert.doesNotMatch(
    overlayCss,
    /#dsh-bottom-captions\.video-overlay\s+\{[^}]*text-shadow:/s
  );
  assert.match(overlayCss, /\.dsh-stage-mode-icon\s*\{\s*color:\s*#ffc862;\s*\}/);
  assert.match(
    overlayCss,
    /\.dsh-cap-original\s+\.dsh-word\.active-current::after\s*\{[^}]*text-shadow:\s*none;/s
  );
  assert.match(
    overlayCss,
    /#dsh-bottom-captions\.video-overlay\s+\.dsh-cap-original\s*\{[^}]*line-height:\s*1\.48;/s
  );
  assert.match(overlayCss, /prefers-reduced-motion:\s*reduce/);

  const wordsSnippet = extractSlice('function buildWords(s)', 'function updateBottom(idx)');
  const highlightSnippet = extractSlice('function updateWordHighlight(s, t)', 'function clearHighlight()');
  assert.doesNotMatch(wordsSnippet, /\bmode\b|legacy|learning/);
  assert.doesNotMatch(highlightSnippet, /\bmode\b|legacy|learning/);
});

test('native YouTube controls stay visible and bottom bar matches Trancy without auto-pause or loop', () => {
  assert.doesNotMatch(overlayCss, /html\.dsh-stage-active\s+#movie_player\s+\.ytp-chrome-bottom\s*,/);
  assert.doesNotMatch(overlayCss, /html\.dsh-stage-active\s+#movie_player\s+\.ytp-gradient-bottom\s*,/);
  assert.doesNotMatch(overlayCss, /html\.dsh-stage-active\s+#movie_player\s+\.ytp-tooltip\s*,/);
  assert.match(overlayCss, /html\.dsh-stage-active\s+#movie_player\s+\.ytp-chrome-bottom\s*\{[^}]*z-index:\s*60/s);
  assert.match(overlayCss, /html\.dsh-stage-active\s+#movie_player\s+\.ytp-settings-menu\s*\{[^}]*z-index:\s*62/s);
  assert.match(overlayCss, /\.dsh-tdict-controls\s*\{[^}]*grid-template-columns:\s*1fr auto 1fr;/s);
  assert.match(overlayCss, /\.dsh-tdict-btn\.play\s*\{[^}]*width:\s*58px;/s);
  assert.match(overlayCss, /\.dsh-tdict-split\s*\{[^}]*gap:\s*2px;/s);
  assert.doesNotMatch(overlayCss, /\.dsh-(?:legacy-timeline|learn-progress|ab-pill)\b/);

  const barSnippet = extractSlice('function buildTrancyControlBar(targetEl)', 'function syncStageViewport()');
  const stageSnippet = extractSlice('function ensureStage()', 'function ensureBottom(');
  assert.match(barSnippet, /dsh-tdict-controls/);
  assert.match(barSnippet, /dsh-tdict-btn play/);
  assert.match(barSnippet, /dsh-tdict-split/);
  assert.match(contentSrc, /rewindVideo\(2\)/);
  assert.doesNotMatch(contentSrc, /legacyAutoEl|legacyRepeatEl|learnAutoEl|learnRepeatEl|toggleAutoPause|toggleRepeat/);
  assert.doesNotMatch(barSnippet, /句末暂停|单句循环/);
  assert.doesNotMatch(stageSnippet, /句末暂停|单句循环/);
});

test('right-side transcript panel renders and highlights whole paragraphs without word-level sweep', () => {
  const buildListSnippet = extractSlice('function buildList()', 'function formatTime(sec)');
  assert.doesNotMatch(buildListSnippet, /dsh-word|data-follow|buildWords|updateWordHighlight/);
  assert.match(buildListSnippet, /orig\.textContent\s*=\s*s\.text/);
  assert.match(overlayCss, /#dsh-sub-overlay\s+\.dsh-item\.active\s*\{[^}]*background:/s);
  assert.doesNotMatch(overlayCss, /#dsh-sub-overlay\s+\.dsh-item\.active[^}]*animation:/s);
});

test('learning mode renders Trancy-style inline bottom subtitles without hiding YouTube layout', () => {
  assert.doesNotMatch(overlayCss, /#dsh-bottom-captions\.video-overlay\s*\{\s*display:\s*none\s*!important;/s);
  assert.doesNotMatch(overlayCss, /html\.dsh-learning-mode,\s*html\.dsh-learning-mode\s+body/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\s*\{[^}]*z-index:\s*58\s*!important;/s);
  assert.match(overlayCss, /#movie_player\.ytp-autohide\s+#dsh-bottom-captions\.video-overlay\s*\{[^}]*bottom:/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\.is-empty\s*\{\s*display:\s*none\s*!important;\s*\}/);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\s+\.dsh-cap-box\s*\{[^}]*backdrop-filter:\s*blur\(10px\)/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\s+\.dsh-cap-box\s*\{[^}]*pointer-events:\s*none;/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\s+\.dsh-cap-original\s*\{[^}]*font-size:\s*var\(--dsh-font-size,\s*21px\);/s);
  assert.match(overlayCss, /#dsh-stage\.learning\s*\{\s*display:\s*none;\s*\}/);

  const stageModeSnippet = extractSlice('function setStageMode(targetMode)', 'function updatePanelTitle()');
  assert.match(stageModeSnippet, /const stageActive = targetMode === 'legacy';/);
  assert.match(stageModeSnippet, /root\.classList\.toggle\('dsh-stage-active', stageActive\);/);

  const ensureBottomSnippet = extractSlice('function ensureBottom()', 'function ensureSpeedPanel()');
  assert.match(ensureBottomSnippet, /if\s*\(mode === 'learning'\)/);
  assert.match(ensureBottomSnippet, /mp\.appendChild\(bottomEl\)/);
  assert.match(ensureBottomSnippet, /bottomEl\.classList\.add\('video-overlay'\)/);

  const syncSlotSnippet = extractSlice('function syncVideoSlotRect()', 'function clearPlayerSlotRect()');
  assert.match(syncSlotSnippet, /if\s*\(!enabled\s*\|\|\s*mode !== 'legacy'\s*\|\|\s*!stageEl\)\s*return;/);

  const modeMenuSnippet = extractSlice('function ensureModeMenu()', 'function showModeMenu(anchor)');
  assert.match(modeMenuSnippet, /视频底部双语字幕 · 保留原生界面/);
  assert.match(modeMenuSnippet, /dsh-menu-provider-row/);
});

test('learning mode avoids hidden list rendering and per-frame layout reads', () => {
  const buildListSnippet = extractSlice('function buildList()', 'function formatTime(sec)');
  assert.match(buildListSnippet, /if\s*\(mode === 'learning'\)\s*return;/);

  const renderSnippet = extractSlice('function render()', 'function updateWordHighlight');
  assert.doesNotMatch(renderSnippet, /syncOverlayCaptionOffset\(/);
  assert.match(contentSrc, /function observeOverlayCaptionLayout\(/);
  assert.match(contentSrc, /new ResizeObserver\(scheduleOverlayCaptionOffsetSync\)/);

  const checkVideoSnippet = extractSlice('async function checkVideo(force)', 'async function acquireAndLoad()');
  assert.match(checkVideoSnippet, /clearBottomCaption\(\)/);
  assert.match(checkVideoSnippet, /clearListContent\(\)/);
});

test('restorePageLayout clears stage geometry and restores sidebar snapshot without reparenting ytd-app', () => {
  const snippet = extractSlice('function captureStageLayoutSnapshot()', 'function toggleStageFullscreen()');
  const rootValues = new Map([
    ['--dsh-stage-width', '1280px'],
    ['--dsh-stage-height', '720px']
  ]);
  const flexyValues = new Map([
    ['--ytd-watch-flexy-sidebar-width', '402px']
  ]);
  const playerStyle = {
    left: '48px',
    top: '64px',
    width: '720px',
    height: '405px',
    position: 'fixed'
  };
  const root = {
    style: {
      getPropertyValue(name) { return rootValues.get(name) || ''; },
      removeProperty(name) { rootValues.delete(name); },
      setProperty(name, value) { rootValues.set(name, value); }
    }
  };
  const flexy = {
    style: {
      getPropertyValue(name) { return flexyValues.get(name) || ''; },
      setProperty(name, value) { flexyValues.set(name, value); }
    }
  };
  const player = { style: playerStyle };
  const body = {
    children: [],
    appendChild(node) {
      this.children.push(node);
      node.parentElement = this;
    }
  };
  const ytdApp = { id: 'ytd-app', parentElement: body };
  body.children.push(ytdApp);
  const ctx = vm.createContext({
    document: {
      documentElement: root,
      body,
      querySelector(selector) {
        if (selector === 'ytd-watch-flexy') return flexy;
        if (selector === '#movie_player') return player;
        if (selector === 'ytd-app') return ytdApp;
        return null;
      }
    },
    window: { innerWidth: 1440 },
    stageEntrySidebarWidth: '352px',
    stageEntryViewportWidth: 1440,
    lastSyncedMp: player,
    lastSlotRectKey: 'stale-key'
  });
  vm.runInContext(snippet, ctx, { filename: 'content-restore-layout.js' });
  ctx.restorePageLayout();

  assert.equal(rootValues.has('--dsh-stage-width'), false);
  assert.equal(rootValues.has('--dsh-stage-height'), false);
  assert.equal(flexyValues.get('--ytd-watch-flexy-sidebar-width'), '352px');
  assert.deepEqual(playerStyle, {
    left: '',
    top: '',
    width: '',
    height: '',
    position: ''
  });
  assert.equal(ctx.stageEntrySidebarWidth, null);
  assert.equal(ctx.stageEntryViewportWidth, 0);
  assert.equal(ctx.lastSyncedMp, null);
  assert.equal(ctx.lastSlotRectKey, '');
  assert.equal(ytdApp.parentElement, body);
  assert.deepEqual(body.children, [ytdApp]);
});

test('restoreStageLayoutSnapshot leaves resized sidebar width untouched', () => {
  const snippet = extractSlice(
    'function restoreStageLayoutSnapshot()',
    'function cancelNativePlayerLayoutSync()'
  );
  const flexyValues = new Map([
    ['--ytd-watch-flexy-sidebar-width', '402px']
  ]);
  const flexy = {
    style: {
      getPropertyValue(name) { return flexyValues.get(name) || ''; },
      setProperty(name, value) { flexyValues.set(name, value); }
    }
  };
  const ctx = vm.createContext({
    document: {
      querySelector(selector) {
        return selector === 'ytd-watch-flexy' ? flexy : null;
      }
    },
    window: { innerWidth: 1920 },
    stageEntrySidebarWidth: '352px',
    stageEntryViewportWidth: 1440
  });
  vm.runInContext(snippet, ctx, { filename: 'content-restore-stage-snapshot.js' });
  ctx.restoreStageLayoutSnapshot();

  assert.equal(flexyValues.get('--ytd-watch-flexy-sidebar-width'), '402px');
  assert.equal(ctx.stageEntrySidebarWidth, null);
  assert.equal(ctx.stageEntryViewportWidth, 0);
});

test('restoreStageLayoutSnapshot removes an inline sidebar width that did not exist before classic mode', () => {
  const snippet = extractSlice(
    'function restoreStageLayoutSnapshot()',
    'function cancelNativePlayerLayoutSync()'
  );
  const flexyValues = new Map([
    ['--ytd-watch-flexy-sidebar-width', '402px']
  ]);
  const flexy = {
    style: {
      getPropertyValue(name) { return flexyValues.get(name) || ''; },
      setProperty(name, value) { flexyValues.set(name, value); },
      removeProperty(name) { flexyValues.delete(name); }
    }
  };
  const ctx = vm.createContext({
    document: {
      querySelector(selector) {
        return selector === 'ytd-watch-flexy' ? flexy : null;
      }
    },
    window: { innerWidth: 1440 },
    stageEntrySidebarWidth: '',
    stageEntryViewportWidth: 1440
  });
  vm.runInContext(snippet, ctx, { filename: 'content-restore-empty-sidebar.js' });
  ctx.restoreStageLayoutSnapshot();

  assert.equal(flexyValues.has('--ytd-watch-flexy-sidebar-width'), false);
  assert.equal(ctx.stageEntrySidebarWidth, null);
  assert.equal(ctx.stageEntryViewportWidth, 0);
});

test('translate button returns to native controls at full width after classic mode', () => {
  assert.match(
    overlayCss,
    /#dsh-translate-btn\s*\{[^}]*width:\s*36px;[^}]*min-width:\s*36px;[^}]*flex:\s*0\s+0\s+36px;/s
  );

  const applyModeSnippet = extractSlice('function applyMode(m)', 'function ensureModeMenu()');
  assert.doesNotMatch(applyModeSnippet, /setStageMode\(/);

  const placementSnippet = extractSlice(
    'function findNativeFullscreenButton()',
    'function mountTranslateButton()'
  );
  assert.match(placementSnippet, /function placeTranslateButtonInNativeChrome\(\)/);
  assert.match(placementSnippet, /fullscreen\.after\(translateBtnEl\)/);
  assert.match(placementSnippet, /translateBtnEl\.classList\.remove\('in-stage'\)/);
  assert.doesNotMatch(placementSnippet, /mode === 'legacy'/);

  const syncSlotSnippet = extractSlice('function syncVideoSlotRect()', 'function clearPlayerSlotRect()');
  assert.match(syncSlotSnippet, /mountStageInBody\(\)/);
  assert.doesNotMatch(syncSlotSnippet, /ytd-app|insertBefore\(/);
  assert.match(syncSlotSnippet, /fitNativeControlsWithinPlayer\(true\)/);

  const stageModeSnippet = extractSlice('function setStageMode(targetMode)', 'function updatePanelTitle()');
  assert.match(
    stageModeSnippet,
    /if \(wasStageActive \|\| shouldResyncNativeLayout\) scheduleNativePlayerLayoutSync\(\);/
  );
});

test('translate button placement follows the active stage class instead of stale saved mode', () => {
  const snippet = extractSlice(
    'function findNativeFullscreenButton()',
    'function mountTranslateButton()'
  );
  const rootClasses = makeFakeClassList();
  const nativeHost = { classList: makeFakeClassList() };
  const fullscreen = {
    parentElement: nativeHost,
    classList: makeFakeClassList(),
    after(node) {
      node.parentElement = nativeHost;
      node.previousElementSibling = fullscreen;
    }
  };
  const stageEl = {
    appendChild(node) {
      node.parentElement = stageEl;
      node.previousElementSibling = null;
    }
  };
  const buttonClasses = makeFakeClassList();
  buttonClasses.add('in-stage');
  const button = {
    parentElement: stageEl,
    previousElementSibling: null,
    isConnected: true,
    classList: buttonClasses
  };
  let ensureStageCalls = 0;
  const ctx = vm.createContext({
    mode: 'legacy',
    enabled: true,
    stageEl,
    translateBtnEl: button,
    ensureStage() { ensureStageCalls += 1; },
    document: {
      documentElement: { classList: rootClasses },
      querySelector(selector) {
        if (
          selector === '#movie_player .ytp-fullscreen-button' ||
          selector === '.ytp-fullscreen-button'
        ) {
          return fullscreen;
        }
        return null;
      }
    }
  });
  vm.runInContext(snippet, ctx, { filename: 'content-placement.js' });

  assert.equal(ctx.syncTranslateButtonPlacement(), true);
  assert.equal(button.parentElement, nativeHost);
  assert.equal(button.previousElementSibling, fullscreen);
  assert.equal(button.classList.contains('in-stage'), false);
  assert.equal(ensureStageCalls, 0);

  rootClasses.add('dsh-stage-active');
  assert.equal(ctx.syncTranslateButtonPlacement(), true);
  assert.equal(button.parentElement, stageEl);
  assert.equal(button.classList.contains('in-stage'), true);
});

test('fitNativeControlsWithinPlayer aligns the native bar when entering and leaving classic mode', () => {
  const snippet = extractSlice(
    'function fitNativeControlsWithinPlayer(forceWidth = false)',
    'function nudgeNativePlayerLayout()'
  );
  const run = ({
    stageActive,
    fullscreen = false,
    forceWidth = false,
    playerLeft,
    playerWidth,
    controlsLeft,
    controlsWidth
  }) => {
    const events = [];
    let currentWidth = controlsWidth;
    const controls = {
      style: {
        get width() { return currentWidth + 'px'; },
        set width(value) {
          events.push(value);
          currentWidth = parseFloat(value);
        }
      },
      getBoundingClientRect() {
        return {
          left: controlsLeft,
          right: controlsLeft + currentWidth,
          width: currentWidth
        };
      }
    };
    const player = {
      classList: {
        contains(name) {
          return fullscreen && name === 'ytp-fullscreen';
        }
      },
      querySelector(selector) {
        return selector === '.ytp-chrome-bottom' ? controls : null;
      },
      getBoundingClientRect() {
        return {
          left: playerLeft,
          right: playerLeft + playerWidth,
          width: playerWidth
        };
      }
    };
    const ctx = vm.createContext({
      document: {
        documentElement: {
          classList: {
            contains(name) {
              return stageActive && name === 'dsh-stage-active';
            }
          }
        },
        querySelector(selector) {
          return selector === '#movie_player' ? player : null;
        },
        fullscreenElement: fullscreen ? player : null
      }
    });
    vm.runInContext(snippet, ctx, { filename: 'content-fit-native-controls.js' });
    ctx.fitNativeControlsWithinPlayer(forceWidth);
    return { events, width: currentWidth };
  };

  const enteredClassic = run({
    stageActive: true,
    playerLeft: 24,
    playerWidth: 1031,
    controlsLeft: 36,
    controlsWidth: 972
  });
  assert.equal(enteredClassic.width, 1007);
  assert.deepEqual(enteredClassic.events, ['1007px']);

  const leftClassic = run({
    stageActive: false,
    playerLeft: 16,
    playerWidth: 996,
    controlsLeft: 28,
    controlsWidth: 1007
  });
  assert.equal(leftClassic.width, 972);
  assert.deepEqual(leftClassic.events, ['972px']);

  const alreadyAligned = run({
    stageActive: true,
    playerLeft: 24,
    playerWidth: 1031,
    controlsLeft: 36,
    controlsWidth: 1007
  });
  assert.equal(alreadyAligned.width, 1007);
  assert.deepEqual(alreadyAligned.events, []);

  const restoredFullscreen = run({
    stageActive: false,
    fullscreen: true,
    playerLeft: 0,
    playerWidth: 1440,
    controlsLeft: 12,
    controlsWidth: 1007
  });
  assert.equal(restoredFullscreen.width, 1416);
  assert.deepEqual(restoredFullscreen.events, ['1416px']);

  const widenedExit = run({
    stageActive: false,
    forceWidth: true,
    playerLeft: 16,
    playerWidth: 1100,
    controlsLeft: 28,
    controlsWidth: 972
  });
  assert.equal(widenedExit.width, 1076);
  assert.deepEqual(widenedExit.events, ['1076px']);
});
