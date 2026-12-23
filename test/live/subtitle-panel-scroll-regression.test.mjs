import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

function extractSlice(startMarker, endMarker) {
  const start = contentSrc.indexOf(startMarker);
  const end = contentSrc.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not locate slice: ${startMarker} .. ${endMarker}`);
  return contentSrc.slice(start, end);
}

class FakeElement {
  constructor(tagName, attributes = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map(Object.entries(attributes));
    this.children = [];
    this.parentNode = null;
    this.shadowRoot = null;
    this.hidden = false;
    this.clientHeight = 0;
    this.scrollHeight = 0;
    this.scrollTop = 0;
    this.offsetParent = {};
    this.listeners = new Map();
    this._text = '';
  }

  get id() {
    return this.getAttribute('id') || '';
  }

  get textContent() {
    return this.children.map((child) => child.textContent).join('') + this._text;
  }

  set textContent(value) {
    this.children = [];
    this._text = String(value ?? '');
  }

  getAttribute(name) {
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }

  remove() {
    if (!this.parentNode) return;
    const index = this.parentNode.children.indexOf(this);
    if (index >= 0) this.parentNode.children.splice(index, 1);
    this.parentNode = null;
  }

  getClientRects() {
    return this.hidden ? [] : [{}];
  }

  matches(selector) {
    for (const raw of String(selector).split(',')) {
      const part = raw.trim();
      if (!part) continue;
      if (part.startsWith('#')) {
        if (this.id === part.slice(1)) return true;
        continue;
      }
      if (part.startsWith('.')) {
        if ((this.getAttribute('class') || '').split(/\s+/).includes(part.slice(1))) return true;
        continue;
      }
      const attr = part.match(/^([a-z0-9-]+)?\[([a-z0-9-]+)="([^"]*)"\]$/i);
      if (attr) {
        const tagMatches = !attr[1] || this.tagName === attr[1].toUpperCase();
        if (tagMatches && this.getAttribute(attr[2]) === attr[3]) return true;
        continue;
      }
      if (this.tagName === part.toUpperCase()) return true;
    }
    return false;
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentNode;
    }
    return null;
  }

  querySelectorAll(selector) {
    const matches = [];
    const visit = (element) => {
      for (const child of element.children) {
        if (child.matches(selector)) matches.push(child);
        visit(child);
      }
    };
    visit(this);
    return matches;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  cloneNode(deep) {
    const clone = new FakeElement(this.tagName, Object.fromEntries(this.attributes));
    clone._text = this._text;
    clone.hidden = this.hidden;
    if (deep) {
      for (const child of this.children) clone.append(child.cloneNode(true));
    }
    return clone;
  }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  dispatchEvent(event) {
    for (const listener of this.listeners.get(event.type) || []) listener.call(this, event);
  }
}

function panelSegment(timestamp, text) {
  const segment = new FakeElement('ytd-transcript-segment-renderer');
  const ts = new FakeElement('div', { class: 'segment-timestamp' });
  ts.textContent = timestamp;
  const content = new FakeElement('div');
  content.textContent = text;
  segment.append(ts, content);
  return segment;
}

function viewModelSegment(timestamp, text) {
  const segment = new FakeElement('transcript-segment-view-model');
  const ts = new FakeElement('span', { class: 'ytwTranscriptSegmentViewModelTimestamp' });
  ts.textContent = timestamp;
  const content = new FakeElement('span', { role: 'text' });
  content.textContent = text;
  segment.append(ts, content);
  return segment;
}

function loadPanelRuntime(panels) {
  const snippet = extractSlice('function deepElements(root)', 'const TRANSCRIPT_LABELS =');
  class FakeEvent {
    constructor(type) {
      this.type = type;
    }
  }
  const ctx = vm.createContext({
    document: {
      querySelectorAll(selector) {
        if (selector === 'ytd-engagement-panel-section-list-renderer') return panels;
        return [];
      }
    },
    Event: FakeEvent,
    sleep: () => Promise.resolve(),
    Date,
    Map,
    Set,
    Math
  });
  vm.runInContext(snippet, ctx, { filename: 'content-panel-runtime.js' });
  return ctx;
}

test('transcript panel discovery never falls back to scanning the page or extension stage', async () => {
  const otherPanel = new FakeElement('ytd-engagement-panel-section-list-renderer', {
    'target-id': 'engagement-panel-comments'
  });
  otherPanel.clientHeight = 200;
  otherPanel.scrollHeight = 50000;
  const otherScroller = new FakeElement('div', { id: 'comments-scroller' });
  otherScroller.clientHeight = 200;
  otherScroller.scrollHeight = 50000;
  otherPanel.append(
    panelSegment('00:03', 'not a transcript panel'),
    otherScroller
  );
  const stage = new FakeElement('div', { id: 'dsh-stage' });
  stage.clientHeight = 500;
  stage.scrollHeight = 100000;
  const stageScroller = new FakeElement('div', { id: 'stage-scroller' });
  stageScroller.clientHeight = 500;
  stageScroller.scrollHeight = 100000;
  stage.append(
    viewModelSegment('00:04', 'extension stage subtitle'),
    stageScroller
  );
  const runtime = loadPanelRuntime([otherPanel]);

  assert.equal(runtime.getTranscriptPanelRoots().length, 0);
  assert.equal(runtime.findTranscriptScroller(), null);
  assert.deepEqual(Array.from(runtime.extractPanelCues()), []);
  const loaded = await runtime.loadAllPanelCues([
    { start: 0, end: 1, text: 'explicit cue only' }
  ]);
  assert.deepEqual(Array.from(loaded, (cue) => cue.text), ['explicit cue only']);
  assert.equal(otherScroller.scrollTop, 0);
  assert.equal(stageScroller.scrollTop, 0);
  assert.ok(stage.scrollHeight > otherPanel.scrollHeight);
});

test('transcript panel structural fallback still supports unfamiliar localized labels', () => {
  const localizedPanel = new FakeElement(
    'ytd-engagement-panel-section-list-renderer',
    {
      'aria-label': 'Transcripción',
      visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
    }
  );
  localizedPanel.clientHeight = 220;
  localizedPanel.scrollHeight = 500;
  localizedPanel.append(panelSegment('00:05', 'localized transcript row'));
  const runtime = loadPanelRuntime([localizedPanel]);

  const roots = runtime.getTranscriptPanelRoots();
  assert.equal(roots.length, 1);
  assert.equal(roots[0], localizedPanel);
  assert.deepEqual(
    Array.from(runtime.extractPanelCues(), (cue) => cue.text),
    ['localized transcript row']
  );
});

test('transcript panel virtual scrolling accumulates every batch without losing or duplicating cues', async () => {
  const panel = new FakeElement('ytd-engagement-panel-section-list-renderer', {
    visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
  });
  const scroller = new FakeElement('div', { id: 'transcript-scroller' });
  scroller.clientHeight = 200;
  scroller.scrollHeight = 500;
  panel.append(scroller);

  panel.shadowRoot = {
    children: [viewModelSegment('00:07', 'shadow segment')]
  };

  const batches = [
    [['00:01', 'first'], ['00:01', 'same second'], ['00:02', 'second']],
    [['00:03', 'third'], ['00:04', 'fourth']],
    [['00:05', 'fifth'], ['00:06', 'sixth'], ['00:01', 'first']]
  ];
  let batchIndex = 0;
  const setBatch = (entries) => {
    scroller.children = [];
    for (const [timestamp, text] of entries) scroller.append(panelSegment(timestamp, text));
  };
  setBatch(batches[0]);
  scroller.addEventListener('scroll', () => {
    batchIndex = Math.min(batchIndex + 1, batches.length - 1);
    setBatch(batches[batchIndex]);
    scroller.scrollHeight = 500 + batchIndex * 200;
  });

  const runtime = loadPanelRuntime([panel]);
  assert.equal(runtime.getTranscriptPanelRoots().length, 1);
  assert.equal(runtime.findTranscriptScroller(), scroller);

  const initial = runtime.extractPanelCues();
  assert.deepEqual(Array.from(initial, (cue) => cue.text), [
    'first',
    'same second',
    'second',
    'shadow segment'
  ]);
  const all = await runtime.loadAllPanelCues(initial);
  assert.deepEqual(Array.from(all, (cue) => cue.text), [
    'first',
    'same second',
    'second',
    'third',
    'fourth',
    'fifth',
    'sixth',
    'shadow segment'
  ]);
  assert.equal(all.length, 8);
});

test('loadAllPanelCues avoids duplicate synthetic scroll on real elements when scrollTop changes', async () => {
  const snippet = extractSlice('function deepElements(root)', 'const TRANSCRIPT_LABELS =');
  class FakeDomElement extends FakeElement {}
  class FakeEvent {
    constructor(type) {
      this.type = type;
    }
  }
  const panel = new FakeDomElement('ytd-engagement-panel-section-list-renderer', {
    visibility: 'ENGAGEMENT_PANEL_VISIBILITY_EXPANDED'
  });
  const scroller = new FakeDomElement('div', { id: 'transcript-scroller' });
  scroller.clientHeight = 200;
  scroller.scrollHeight = 500;
  panel.append(scroller);

  let scrollEvents = 0;
  let nativeScheduled = false;
  const batches = [
    [['00:01', 'batch0']],
    [['00:02', 'batch1']],
    [['00:03', 'batch2']]
  ];
  let batchIndex = 0;
  const setBatch = (entries) => {
    scroller.children = [];
    for (const [timestamp, text] of entries) scroller.append(panelSegment(timestamp, text));
  };
  setBatch(batches[0]);
  let internalTop = 0;
  Object.defineProperty(scroller, 'scrollTop', {
    get() { return internalTop; },
    set(val) {
      const changed = val !== internalTop;
      internalTop = val;
      if (changed) nativeScheduled = true;
    }
  });
  scroller.addEventListener('scroll', () => {
    scrollEvents += 1;
    batchIndex = Math.min(batchIndex + 1, batches.length - 1);
    setBatch(batches[batchIndex]);
    scroller.scrollHeight = 500 + batchIndex * 200;
  });

  const ctx = vm.createContext({
    Element: FakeDomElement,
    document: {
      querySelectorAll(selector) {
        if (selector === 'ytd-engagement-panel-section-list-renderer') return [panel];
        return [];
      }
    },
    Event: FakeEvent,
    sleep: () => {
      if (nativeScheduled) {
        nativeScheduled = false;
        scroller.dispatchEvent(new FakeEvent('scroll'));
      }
      return Promise.resolve();
    },
    Date,
    Map,
    Set,
    Math
  });
  vm.runInContext(snippet, ctx, { filename: 'content-panel-scroll-real.js' });

  const all = await ctx.loadAllPanelCues(ctx.extractPanelCues());
  assert.deepEqual(Array.from(all, (cue) => cue.text), ['batch0', 'batch1', 'batch2']);
  assert.ok(scrollEvents >= 2);
});

function classList(initial = []) {
  const values = new Set(initial);
  return {
    add(name) { values.add(name); },
    remove(name) { values.delete(name); },
    contains(name) { return values.has(name); }
  };
}

function loadHighlightRuntime() {
  const snippet = extractSlice('function clearHighlight()', 'function updateItemTranslation(idx)');
  const ctx = vm.createContext({
    mode: 'legacy',
    listEl: null,
    learnListEl: null,
    itemEls: [],
    sentences: [],
    lastActiveKey: null,
    Math,
    Number
  });
  vm.runInContext(snippet, ctx, { filename: 'content-highlight.js' });
  return ctx;
}

test('highlightActive uses bounding rects and scrolls the transcript list to the one-third anchor', () => {
  const runtime = loadHighlightRuntime();
  const scrolled = [];
  const box = {
    offsetTop: 99999,
    clientHeight: 300,
    scrollHeight: 5000,
    scrollTop: 400,
    getBoundingClientRect() { return { top: 100, bottom: 400, height: 300 }; },
    scrollTo(options) { scrolled.push(options); }
  };
  const item = {
    offsetTop: 999999,
    classList: classList(),
    getBoundingClientRect() { return { top: 500, bottom: 550, height: 50 }; }
  };
  runtime.mode = 'legacy';
  runtime.listEl = box;
  runtime.itemEls = [item];
  runtime.sentences = [{ key: 'current' }];

  runtime.highlightActive(0);
  assert.equal(scrolled.length, 1);
  assert.equal(scrolled[0].top, 700);
  assert.equal(scrolled[0].behavior, 'smooth');
  assert.equal(item.classList.contains('active'), true);

  runtime.mode = 'learning';
  const learningBox = {
    clientHeight: 300,
    scrollHeight: 10000,
    scrollTop: 0,
    getBoundingClientRect() { return { top: 50, bottom: 350, height: 300 }; },
    scrollTo(options) { scrolled.push(options); }
  };
  runtime.listEl = null;
  runtime.learnListEl = learningBox;
  item.getBoundingClientRect = () => ({ top: 3950, bottom: 4000, height: 50 });
  runtime.highlightActive(0);
  assert.equal(scrolled[1].top, 3800);
  assert.equal(scrolled[1].behavior, 'instant');
});

function loadRenderRuntime() {
  const snippet = extractSlice('function render()', 'function getVisibleSentenceRange(');
  let activeIndex = 0;
  const video = { currentTime: 10, paused: false };
  const ctx = vm.createContext({
    videoEl: () => video,
    refreshControllers() {},
    repeatOn: false,
    repeatIdx: -1,
    autoPause: false,
    lastPlayIdx: -1,
    lastPlayTime: -1,
    autoPausedKey: null,
    lastActiveKey: null,
    lastRenderKey: null,
    mode: 'legacy',
    listEl: null,
    learnListEl: null,
    itemEls: [],
    sentences: [{ start: 0, end: 2, text: 'old sentence', key: 'old-key' }],
    bottomEl: {},
    bottomOrigEl: { textContent: '' },
    bottomTransEl: { textContent: '', classList: classList() },
    findActive() { return activeIndex; },
    updateBottom() {},
    wordEls: [],
    wordTimes: []
  });
  vm.runInContext(snippet, ctx, { filename: 'content-render.js' });
  return {
    ctx,
    setActiveIndex(index) { activeIndex = index; }
  };
}

test('render clears stale bottom subtitles and highlight during gaps or before the first cue', () => {
  const runtime = loadRenderRuntime();
  const { ctx } = runtime;
  const gapActiveRow = { classList: classList(['active']) };
  ctx.itemEls = [gapActiveRow];
  ctx.lastActiveKey = 'old-key';
  ctx.bottomOrigEl.textContent = 'stale original';
  ctx.bottomTransEl.textContent = 'stale translation';
  ctx.lastRenderKey = 'old-key';

  ctx.render();
  assert.equal(ctx.bottomOrigEl.textContent, '');
  assert.equal(ctx.bottomTransEl.textContent, '');
  assert.equal(ctx.lastActiveKey, null);
  assert.equal(gapActiveRow.classList.contains('active'), false);
  assert.equal(ctx.lastRenderKey, null);

  runtime.setActiveIndex(-1);
  ctx.lastActiveKey = 'old-key';
  const activeRow = { classList: classList(['active']) };
  ctx.itemEls = [activeRow];
  ctx.bottomOrigEl.textContent = 'another stale value';
  ctx.render();
  assert.equal(ctx.bottomOrigEl.textContent, '');
  assert.equal(ctx.lastActiveKey, null);
  assert.equal(activeRow.classList.contains('active'), false);
});

function loadPlaybackIntegrationRuntime() {
  const highlightSnippet = extractSlice(
    'function clearHighlight()',
    'function updateItemTranslation(idx)'
  );
  const findActiveSnippet = extractSlice(
    'function findActive(t)',
    'function canScheduleKey('
  );
  const renderSnippet = extractSlice(
    'function render()',
    'function getVisibleSentenceRange('
  );
  const video = { currentTime: 1, paused: true };
  const sentences = Array.from({ length: 10 }, (_, index) => ({
    start: 2 + index * 5,
    end: 4 + index * 5,
    text: `Sentence ${index}`,
    key: `sentence-${index}`
  }));
  const box = {
    clientHeight: 300,
    scrollHeight: 5000,
    scrollTop: 0,
    getBoundingClientRect() {
      return { top: 100, bottom: 400, height: 300 };
    },
    scrollTo(options) {
      this.scrollTop = options.top;
    }
  };
  const itemEls = sentences.map((_, index) => ({
    classList: classList(),
    querySelector() {
      return null;
    },
    getBoundingClientRect() {
      const top = 100 + index * 100 - box.scrollTop;
      return { top, bottom: top + 100, height: 100 };
    }
  }));
  const bottomOrigEl = { textContent: '' };
  const bottomTransEl = { textContent: '', classList: classList() };
  const ctx = vm.createContext({
    videoEl: () => video,
    refreshControllers() {},
    repeatOn: false,
    repeatIdx: -1,
    autoPause: false,
    lastPlayIdx: -1,
    lastPlayTime: -1,
    autoPausedKey: null,
    lastActiveKey: null,
    lastRenderKey: null,
    mode: 'legacy',
    listEl: box,
    learnListEl: null,
    itemEls,
    sentences,
    bottomEl: {},
    bottomOrigEl,
    bottomTransEl,
    updateBottom(index) {
      ctx.lastRenderKey = sentences[index].key;
      bottomOrigEl.textContent = sentences[index].text;
      bottomTransEl.textContent = `ZH:${sentences[index].text}`;
    },
    wordEls: [],
    wordTimes: [],
    Math,
    Number
  });
  vm.runInContext(
    `${highlightSnippet}\n${findActiveSnippet}\n${renderSnippet}`,
    ctx,
    { filename: 'content-playback-integration.js' }
  );
  return { ctx, video, box, sentences, itemEls, bottomOrigEl, bottomTransEl };
}

test('playback time drives highlight, scroll follow, gap cleanup, and recovery end to end', () => {
  const runtime = loadPlaybackIntegrationRuntime();
  const { ctx, video, box, sentences, itemEls, bottomOrigEl, bottomTransEl } = runtime;

  video.currentTime = 1;
  ctx.render();
  assert.equal(ctx.lastActiveKey, null);
  assert.equal(bottomOrigEl.textContent, '');
  assert.equal(itemEls.some((row) => row.classList.contains('active')), false);

  video.currentTime = 42.5;
  ctx.render();
  assert.equal(ctx.lastActiveKey, sentences[8].key);
  assert.equal(box.scrollTop, 700);
  assert.equal(itemEls[8].classList.contains('active'), true);
  assert.equal(itemEls.filter((row) => row.classList.contains('active')).length, 1);
  assert.equal(bottomOrigEl.textContent, 'Sentence 8');
  assert.equal(bottomTransEl.textContent, 'ZH:Sentence 8');

  video.currentTime = 45;
  ctx.render();
  assert.equal(ctx.lastActiveKey, null);
  assert.equal(itemEls.some((row) => row.classList.contains('active')), false);
  assert.equal(bottomOrigEl.textContent, '');
  assert.equal(bottomTransEl.textContent, '');

  video.currentTime = 42.5;
  ctx.render();
  assert.equal(ctx.lastActiveKey, sentences[8].key);
  assert.equal(itemEls[8].classList.contains('active'), true);
  assert.equal(bottomOrigEl.textContent, 'Sentence 8');

  video.currentTime = 7.5;
  ctx.render();
  assert.equal(ctx.lastActiveKey, sentences[1].key);
  assert.equal(box.scrollTop, 0);
  assert.equal(itemEls[1].classList.contains('active'), true);
  assert.equal(itemEls.filter((row) => row.classList.contains('active')).length, 1);
});
