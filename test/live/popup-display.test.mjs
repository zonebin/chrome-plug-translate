import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

const popupHtml = fs.readFileSync(path.join(root, 'popup.html'), 'utf8');
const popupJs = fs.readFileSync(path.join(root, 'popup.js'), 'utf8');
const optionsHtml = fs.readFileSync(path.join(root, 'options.html'), 'utf8');
const optionsJs = fs.readFileSync(path.join(root, 'options.js'), 'utf8');
const overlayCss = fs.readFileSync(path.join(root, 'overlay.css'), 'utf8');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

function extractSlice(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function createMockElement(tag) {
  const props = new Map();
  const classes = new Set();
  return {
    tag,
    style: {
      display: '',
      setProperty(k, v) { props.set(k, String(v)); },
      removeProperty(k) { props.delete(k); },
      getPropertyValue(k) { return props.get(k) || ''; }
    },
    classList: {
      add(c) { classes.add(c); },
      remove(c) { classes.delete(c); },
      toggle(c, force) {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
          return classes.has(c);
        }
        if (force) classes.add(c);
        else classes.delete(c);
        return force;
      },
      contains(c) { return classes.has(c); }
    }
  };
}

test('popup hosts dual tabs, live preview, and all 7 subtitle display controls', () => {
  for (const id of [
    'tabGeneral',
    'tabDisplay',
    'panelGeneral',
    'panelDisplay',
    'previewBox',
    'previewOrig',
    'previewTrans',
    'showOriginal',
    'showTranslation',
    'fontSize',
    'fontSizeVal',
    'backgroundOpacity',
    'backgroundOpacityVal',
    'bottomOffset',
    'bottomOffsetRange',
    'originalColor',
    'originalColorHex',
    'translationColor',
    'translationColorHex',
    'resetDisplay'
  ]) {
    assert.match(popupHtml, new RegExp(`id="${id}"`), `popup.html missing #${id}`);
  }
  assert.match(popupJs, /hadPendingDisplaySave/);
  assert.match(popupJs, /chrome\.storage\.onChanged/);
  assert.match(popupJs, /ArrowRight/);
});

test('options page replaces duplicate display inputs with a guidance card and preserves popup settings on save', () => {
  for (const id of [
    'showOriginal',
    'showTranslation',
    'fontSize',
    'fontSizeVal',
    'originalColor',
    'translationColor',
    'backgroundOpacity',
    'backgroundOpacityVal',
    'bottomOffset'
  ]) {
    assert.doesNotMatch(optionsHtml, new RegExp(`id="${id}"`), `options.html should not duplicate #${id}`);
  }
  assert.match(optionsHtml, /class="moved-note"/);
  assert.match(optionsHtml, /字幕显示/);

  const collectSlice = extractSlice(optionsJs, 'function collect()', 'async function ensurePermissionForCustom');
  for (const key of [
    'showOriginal',
    'showTranslation',
    'fontSize',
    'originalColor',
    'translationColor',
    'backgroundOpacity',
    'bottomOffset'
  ]) {
    assert.doesNotMatch(collectSlice, new RegExp(`\\b${key}\\s*:`), `options.js collect() must not overwrite ${key}`);
  }
});

test('overlay.css binds all live caption CSS variables for legacy and learning modes', () => {
  assert.match(overlayCss, /#dsh-bottom-captions\s+\.dsh-cap-box\s*\{[^}]*background:\s*var\(--dsh-cap-bg,/s);
  assert.match(overlayCss, /#dsh-bottom-captions\s+\.dsh-cap-box\s*\{[^}]*margin-bottom:\s*var\(--dsh-bottom-offset,/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\s*\{[^}]*bottom:\s*calc\(var\(--dsh-cap-controls-bottom,[^)]*\)\s*\+\s*var\(--dsh-bottom-offset,/s);
  assert.match(overlayCss, /#movie_player\.ytp-autohide\s+#dsh-bottom-captions\.video-overlay\s*\{[^}]*bottom:\s*calc\([^;]*var\(--dsh-bottom-offset,/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\s+\.dsh-cap-box\s*\{[^}]*background:\s*var\(--dsh-cap-bg,/s);
  assert.match(overlayCss, /#dsh-bottom-captions\.video-overlay\.no-bg\s+\.dsh-cap-box\s*\{[^}]*backdrop-filter:\s*none;/s);
  assert.match(overlayCss, /\.dsh-cap-original\s*\{[^}]*font-size:\s*var\(--dsh-font-size,\s*21px\);/s);
  assert.match(overlayCss, /\.dsh-cap-original\s*\{[^}]*color:\s*var\(--dsh-orig-color,/s);
  assert.match(overlayCss, /\.dsh-cap-translation\s*\{[^}]*font-size:\s*calc\(var\(--dsh-font-size,\s*21px\)\s*\*\s*0\.84\);/s);
  assert.match(overlayCss, /\.dsh-cap-translation\s*\{[^}]*color:\s*var\(--dsh-trans-color,/s);
  assert.match(overlayCss, /#dsh-sub-overlay\s+\.dsh-original\s*\{[^}]*color:\s*var\(--dsh-orig-color,/s);
  assert.match(overlayCss, /#dsh-sub-overlay\s+\.dsh-translation\s*\{[^}]*color:\s*var\(--dsh-trans-color,/s);
});

test('content.js applies display-only updates live without clearing retries or rebuilding list and clamps font size 14-36', () => {
  const helpersSlice = extractSlice(contentSrc, 'function clampDisplayNumber(', 'function setBtnIcon(');
  const changeFontSlice = extractSlice(contentSrc, 'function changeFontSize(delta)', 'function setLearnRate(');
  const applyUpdateSlice = extractSlice(contentSrc, 'function applySettingsUpdate(rawSettings)', 'function wireMessages()');

  assert.match(changeFontSlice, /Math\.max\(14,\s*Math\.min\(36,/);

  const DEFAULTS = {
    enabled: true,
    mode: 'legacy',
    sourceLang: 'auto',
    targetLang: 'zh-CN',
    provider: 'google',
    model: '',
    promptCacheTag: 'default',
    showOriginal: true,
    showTranslation: true,
    fontSize: 21,
    originalColor: '#e8e8e8',
    translationColor: '#9a9a9a',
    backgroundOpacity: 0.97,
    bottomOffset: 8
  };

  const bottomEl = createMockElement('div');
  const bottomOrigEl = createMockElement('div');
  const bottomTransEl = createMockElement('div');
  const stageEl = createMockElement('div');
  const itemOrig = createMockElement('div');
  const itemTrans = createMockElement('div');
  const itemEls = [{
    querySelector(sel) {
      if (sel === '.dsh-original') return itemOrig;
      if (sel === '.dsh-translation') return itemTrans;
      return null;
    }
  }];

  let buildListCalls = 0;
  let failedClears = 0;
  const failedKeys = new Set(['k1']);
  const retryMeta = new Map([['k1', { attempts: 1, nextAt: 999 }]]);
  const savedPatches = [];
  const sandbox = {
    DEFAULTS,
    HEX_COLOR_RE: /^#[0-9a-f]{6}$/i,
    clampNumber: (v, min, max, fb) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
    },
    toPublicSettings: (raw) => Object.assign({}, DEFAULTS, raw),
    settings: Object.assign({}, DEFAULTS),
    mode: 'legacy',
    enabled: true,
    sentences: [{ key: 'k0', text: 'Hello LLM' }],
    transCache: new Map([['k0', '你好 LLM']]),
    translating: new Set(),
    failedKeys: {
      clear() { failedClears += 1; failedKeys.clear(); },
      get size() { return failedKeys.size; }
    },
    retryMeta: {
      clear() { retryMeta.clear(); },
      get size() { return retryMeta.size; }
    },
    cooldownUntil: 1234,
    translationGen: 0,
    bottomEl,
    bottomOrigEl,
    bottomTransEl,
    stageEl,
    itemEls,
    currentSentenceIndex: () => 0,
    refreshControllers: () => {},
    updatePanelTitle: () => {},
    buildList: () => { buildListCalls += 1; },
    saveSettings: (patch) => { savedPatches.push(patch); },
    isVideoPage: () => true,
    ensureBottom: () => {},
    acquireAndLoad: () => {},
    safeStart: () => {},
    stop: () => {},
    cachePrefix: () => 'p:',
    hashText: (t) => t,
    loadCacheFor: () => {},
    highlightActive: () => {},
    refreshStageMeta: () => {},
    refreshTranslateButton: () => {},
    lastRenderKey: null,
    lastActiveKey: null,
    currentVideoId: 'vid1',
    cues: []
  };
  sandbox.applyStyles = function applyStyles() {
    sandbox.applyDisplayCssVars(stageEl, sandbox.settings);
  };

  vm.runInNewContext(`${helpersSlice}\n${changeFontSlice}\n${applyUpdateSlice}`, sandbox);

  // Style-only update: custom colors, font size, opacity 0, bottom offset 44
  sandbox.applySettingsUpdate({
    fontSize: 30,
    originalColor: '#66e0ff',
    translationColor: '#ffe082',
    backgroundOpacity: 0,
    bottomOffset: 44
  });

  assert.equal(buildListCalls, 0);
  assert.equal(failedClears, 0);
  assert.equal(failedKeys.size, 1);
  assert.equal(retryMeta.size, 1);
  assert.equal(sandbox.cooldownUntil, 1234);
  assert.equal(bottomEl.style.getPropertyValue('--dsh-font-size'), '30px');
  assert.equal(bottomEl.style.getPropertyValue('--dsh-orig-color'), '#66e0ff');
  assert.equal(bottomEl.style.getPropertyValue('--dsh-trans-color'), '#ffe082');
  assert.equal(bottomEl.style.getPropertyValue('--dsh-cap-bg'), 'rgba(12, 12, 14, 0)');
  assert.equal(bottomEl.style.getPropertyValue('--dsh-bottom-offset'), '44px');
  assert.equal(bottomEl.classList.contains('no-bg'), true);
  assert.equal(bottomOrigEl.style.getPropertyValue('--dsh-cap-base'), '#66e0ff');
  assert.equal(stageEl.style.getPropertyValue('--dsh-font-size'), '30px');

  // Restore default originalColor removes --dsh-cap-base override; hide translation without rebuild
  sandbox.applySettingsUpdate({
    fontSize: 21,
    originalColor: '#e8e8e8',
    translationColor: '#9a9a9a',
    backgroundOpacity: 0.97,
    bottomOffset: 8,
    showTranslation: false
  });
  assert.equal(buildListCalls, 0);
  assert.equal(failedClears, 0);
  assert.equal(bottomEl.classList.contains('no-bg'), false);
  assert.equal(bottomOrigEl.style.getPropertyValue('--dsh-cap-base'), '');
  assert.equal(bottomTransEl.style.display, 'none');
  assert.equal(itemTrans.style.display, 'none');

  // changeFontSize clamps to 14-36
  sandbox.settings.fontSize = 35;
  sandbox.changeFontSize(5);
  assert.equal(sandbox.settings.fontSize, 36);
  sandbox.settings.fontSize = 15;
  sandbox.changeFontSize(-5);
  assert.equal(sandbox.settings.fontSize, 14);
  assert.deepEqual(JSON.parse(JSON.stringify(savedPatches)), [{ fontSize: 36 }, { fontSize: 14 }]);
});

test('popup closes after save and opens setup page for configured paid providers; background activates tab', () => {
  const backgroundJs = fs.readFileSync(path.join(root, 'background.js'), 'utf8');
  assert.match(popupJs, /if\s*\(typeof\s+window\.close\s*===\s*'function'\)\s*window\.close\(\)/);
  assert.match(popupJs, /chrome\.tabs\.create\(\{\s*url,\s*active:\s*true\s*\}\)/);
  assert.match(popupJs, /await\s+openSettingsForProvider\(nextProvider,\s*false\)/);
  assert.match(backgroundJs, /chrome\.tabs\.create\(\{\s*url:\s*optionsUrl,\s*active:\s*true\s*\}\)/);
});

test('in-player mode menu exposes subtitle display panel and opens setup page for configured paid engines', () => {
  const modeMenuSlice = extractSlice(contentSrc, 'function ensureModeMenu()', 'function syncDisplayMenuFromSettings(');
  assert.match(modeMenuSlice, /dsh-menu-display-row/);
  assert.match(modeMenuSlice, /showDisplayMenu\(/);
  assert.match(contentSrc, /function ensureDisplayMenu\(/);
  assert.match(contentSrc, /function showDisplayMenu\(/);
  assert.match(contentSrc, /function hideDisplayMenu\(/);
  assert.match(overlayCss, /\.dsh-menu-display-row\s*\{/);
  assert.match(overlayCss, /\.dsh-display-menu\s*\{/);
  assert.match(overlayCss, /\.dsh-disp-color-swatch\s+input\[type="color"\]/);

  const applyProviderSlice = extractSlice(contentSrc, 'async function applyProvider(providerKey)', 'function ensureEngineMenu()');
  assert.match(applyProviderSlice, /当前已使用 Google 翻译/);
  assert.equal((applyProviderSlice.match(/openKeySetupPage\(/g) || []).length >= 3, true);
});
