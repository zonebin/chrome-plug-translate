import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..', '..');
const contentSrc = fs.readFileSync(path.join(root, 'content.js'), 'utf8');

function readNumericConst(name) {
  const match = contentSrc.match(new RegExp(`const ${name} = (\\d+);`));
  assert.ok(match, `Could not locate const ${name} in content.js`);
  return Number(match[1]);
}

const MAX_INFLIGHT_TRANSLATIONS = readNumericConst('MAX_INFLIGHT_TRANSLATIONS');
const MAX_SENTENCE_RETRIES = readNumericConst('MAX_SENTENCE_RETRIES');

function extractSlice(startMarker, endMarker) {
  const start = contentSrc.indexOf(startMarker);
  const end = contentSrc.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `Could not locate slice: ${startMarker} .. ${endMarker}`);
  return contentSrc.slice(start, end);
}

function makeFakePanelHarness({ total = 30, visibleStart = 0, visibleEnd = 15, activeIdx = 1, respond }) {
  const sentences = Array.from({ length: total }, (_, i) => ({
    start: i * 5,
    end: (i + 1) * 5,
    text: `Sentence ${i}`,
    key: `vid:auto:简体中文:google::${i}:h${i}`
  }));

  const rowHeight = 40;
  let scrollTop = visibleStart * rowHeight;
  const viewHeight = (visibleEnd - visibleStart + 1) * rowHeight;

  const itemEls = sentences.map((_, i) => {
    const transEl = {
      textContent: '',
      classes: new Set(['pending']),
      classList: {
        add(c) { this.owner.classes.add(c); },
        remove(c) { this.owner.classes.delete(c); },
        contains(c) { return this.owner.classes.has(c); }
      }
    };
    transEl.classList.owner = transEl;
    return {
      // Deliberately bogus offsetTop to prove visibility uses getBoundingClientRect().
      offsetTop: 999999,
      getBoundingClientRect() {
        const top = i * rowHeight - scrollTop;
        return { top, bottom: top + rowHeight, height: rowHeight };
      },
      querySelector(sel) {
        return sel === '.dsh-translation' ? transEl : null;
      },
      _transEl: transEl
    };
  });

  const scrollBox = {
    offsetTop: 0,
    getBoundingClientRect() {
      return { top: 0, bottom: viewHeight, height: viewHeight };
    }
  };

  let fakeNow = 1_000_000;
  const timers = [];
  const requests = [];
  const storage = {};

  const schedulerCode = extractSlice(
    'function updateItemTranslation(idx)',
    '/* ---------------- 视频检测 / SPA 导航 ---------------- */'
  );

  const ctx = vm.createContext({
    mode: 'legacy',
    enabled: true,
    document: { hidden: false },
    settings: { sourceLang: 'auto', targetLang: '简体中文', provider: 'google', model: '' },
    currentVideoId: 'vid',
    listEl: scrollBox,
    learnListEl: null,
    itemEls,
    sentences,
    transCache: new Map(),
    translating: new Set(),
    failedKeys: new Set(),
    retryMeta: new Map(),
    cooldownUntil: 0,
    translationGen: 1,
    MAX_INFLIGHT_TRANSLATIONS,
    MAX_SENTENCE_RETRIES,
    bottomTransEl: null,
    lastRenderKey: null,
    lastTranslateError: '',
    currentTime: () => activeIdx * 5 + 1,
    updatePanelTitle: () => {},
    Date: { now: () => fakeNow },
    Math,
    Set,
    Map,
    Array,
    setTimeout(fn, delay) {
      timers.push({ fn, due: fakeNow + (delay || 0) });
      return timers.length;
    },
    chrome: {
      runtime: {
        sendMessage(msg) {
          requests.push(msg.text);
          return Promise.resolve(respond(msg.text, requests.length));
        }
      },
      storage: {
        local: {
          get(key, cb) {
            const value = { [key]: storage[key] };
            if (typeof cb === 'function') {
              cb(value);
              return;
            }
            return Promise.resolve(value);
          },
          set(obj, cb) {
            Object.assign(storage, obj);
            if (typeof cb === 'function') cb();
            return Promise.resolve();
          }
        }
      }
    }
  });

  vm.runInContext(schedulerCode, ctx, { filename: 'content-right-panel-runtime.js' });

  async function drain(steps = 120) {
    for (let s = 0; s < steps; s++) {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      if (!timers.length) break;
      timers.sort((a, b) => a.due - b.due);
      const next = timers.shift();
      if (next.due > fakeNow) fakeNow = next.due;
      next.fn();
    }
  }

  return {
    ctx,
    sentences,
    itemEls,
    requests,
    storage,
    drain,
    advance(ms) { fakeNow += ms; },
    setScrollRange(startIdx) { scrollTop = startIdx * rowHeight; },
    translatedAt(i) { return itemEls[i]._transEl.textContent; }
  };
}

test('classic mode translates ALL visible right-panel rows (both upper and lower halves), not just active+3', async () => {
  const h = makeFakePanelHarness({
    total: 24,
    visibleStart: 0,
    visibleEnd: 15,
    activeIdx: 1,
    respond: (text) => ({ ok: true, translated: `ZH:${text}` })
  });

  h.ctx.scheduleTranslations();
  await h.drain(200);

  // Visible rows must enter the queue before offscreen backfill rows.
  const firstVisibleBatch = h.requests.slice(0, 16).map((text) => Number(text.replace('Sentence ', '')));
  assert.deepEqual(new Set(firstVisibleBatch), new Set(Array.from({ length: 16 }, (_, i) => i)));
  assert.ok(h.requests.findIndex((text) => text === 'Sentence 16') >= 16);

  // Every visible row (including lower half 8..15) MUST be translated.
  for (let i = 0; i <= 15; i++) {
    assert.equal(h.translatedAt(i), `ZH:Sentence ${i}`, `visible row ${i} should be translated`);
    assert.equal(h.itemEls[i]._transEl.classes.has('pending'), false);
  }
  // Progressive backfill also completes the remaining rows.
  for (let i = 16; i < 24; i++) {
    assert.equal(h.translatedAt(i), `ZH:Sentence ${i}`, `row ${i} should be backfilled`);
  }
});

test('getVisibleSentenceRange uses getBoundingClientRect instead of broken offsetTop', () => {
  const h = makeFakePanelHarness({
    total: 30,
    visibleStart: 10,
    visibleEnd: 18,
    activeIdx: 1,
    respond: (text) => ({ ok: true, translated: `ZH:${text}` })
  });

  const range = h.ctx.getVisibleSentenceRange(2);
  assert.equal(range.start, 10);
  assert.equal(range.end, 20);
});

test('visible lower-half rows are prioritized over offscreen rows when user scrolls', () => {
  const h = makeFakePanelHarness({
    total: 30,
    visibleStart: 14,
    visibleEnd: 22,
    activeIdx: 1,
    respond: (text) => ({ ok: true, translated: `ZH:${text}` })
  });
  const order = Array.from(h.ctx.pickTranslationCandidateIndices(1, h.ctx.getVisibleSentenceRange(0), 30));
  assert.deepEqual(order.slice(0, 4), [1, 2, 3, 4]);
  assert.deepEqual(order.slice(4, 13), [14, 15, 16, 17, 18, 19, 20, 21, 22]);
});

test('scrolling to lower-half visible rows translates all of them even when active sentence is offscreen', async () => {
  const activeIndices = new Set([1, 2, 3, 4]);
  const visibleIndices = new Set(Array.from({ length: 9 }, (_, i) => 17 + i));
  const h = makeFakePanelHarness({
    total: 30,
    visibleStart: 0,
    visibleEnd: 8,
    activeIdx: 1,
    respond: (text) => {
      const idx = Number(text.replace('Sentence ', ''));
      if (activeIndices.has(idx) || visibleIndices.has(idx)) {
        return { ok: true, translated: `ZH:${text}` };
      }
      // Keep offscreen backfill pending so this test proves visible rows complete first.
      return new Promise(() => {});
    }
  });

  h.setScrollRange(17);
  h.ctx.refreshVisibleTranslations();
  h.ctx.scheduleTranslations();
  await h.drain(80);

  for (let i = 17; i <= 25; i++) {
    assert.equal(h.translatedAt(i), `ZH:Sentence ${i}`, `scrolled visible row ${i} should be translated`);
  }
});

test('asynchronous cache load hydrates every visible row including lower half', async () => {
  const h = makeFakePanelHarness({
    total: 20,
    visibleStart: 0,
    visibleEnd: 12,
    activeIdx: 1,
    respond: (text) => ({ ok: true, translated: `ZH:${text}` })
  });
  const cached = {};
  for (let i = 0; i <= 12; i++) cached[h.sentences[i].key] = `CACHE:${i}`;
  h.storage.transcache = cached;

  await h.ctx.loadCacheFor('vid');

  for (let i = 0; i <= 12; i++) {
    assert.equal(h.translatedAt(i), `CACHE:${i}`, `visible row ${i} should hydrate from cache`);
  }
});

test('transient failure on a visible row retries after backoff instead of staying permanently untranslated', async () => {
  const seen = new Map();
  const h = makeFakePanelHarness({
    total: 8,
    visibleStart: 0,
    visibleEnd: 7,
    activeIdx: 0,
    respond: (text) => {
      const count = (seen.get(text) || 0) + 1;
      seen.set(text, count);
      if (text === 'Sentence 5' && count === 1) {
        return { ok: false, error: 'temporary timeout', category: 'retryable' };
      }
      return { ok: true, translated: `ZH:${text}` };
    }
  });

  h.ctx.scheduleTranslations();
  await h.drain(60);
  // Advance past 2s backoff and re-schedule visible rows.
  h.advance(2500);
  h.ctx.scheduleTranslations();
  await h.drain(60);

  assert.equal(seen.get('Sentence 5'), 2);
  assert.equal(h.translatedAt(5), 'ZH:Sentence 5');
});

test('authentication failure marks row as error cleanly without retry storm', async () => {
  let calls = 0;
  const h = makeFakePanelHarness({
    total: 1,
    visibleStart: 0,
    visibleEnd: 0,
    activeIdx: 0,
    respond: () => {
      calls += 1;
      return { ok: false, error: '401 invalid key', category: 'authentication' };
    }
  });

  h.ctx.scheduleTranslations();
  await h.drain(20);
  h.advance(20_000);
  h.ctx.scheduleTranslations();
  await h.drain(20);

  assert.equal(calls, 1);
  assert.equal(h.translatedAt(0), '⚠️ 翻译失败');
  assert.equal(h.itemEls[0]._transEl.classes.has('error'), true);
});
