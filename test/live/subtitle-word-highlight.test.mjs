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

test('overlay.css defines Trancy-style word sweep animation for legacy and learning modes', () => {
  assert.match(overlayCss, /@keyframes\s+dshWordFill/);
  assert.match(overlayCss, /\.dsh-cap-original\s+\.dsh-word\.active-current::after/);
  assert.match(overlayCss, /content:\s*attr\(data-follow\)/);
  assert.match(overlayCss, /background-clip:\s*text/);
  assert.match(overlayCss, /animation-play-state:\s*paused/);
  assert.match(overlayCss, /#dsh-stage\.legacy\s+\.dsh-cap-original/);
  assert.match(overlayCss, /#dsh-stage\.learning\s+\.dsh-cap-original/);
  assert.match(overlayCss, /prefers-reduced-motion:\s*reduce/);
});

test('right-side transcript panel renders and highlights whole paragraphs without word-level sweep', () => {
  const buildListSnippet = extractSlice('function buildList()', 'function formatTime(sec)');
  assert.doesNotMatch(buildListSnippet, /dsh-word|data-follow|buildWords|updateWordHighlight/);
  assert.match(buildListSnippet, /orig\.textContent\s*=\s*s\.text/);
  assert.match(overlayCss, /#dsh-sub-overlay\s+\.dsh-item\.active\s*\{[^}]*background:/s);
  assert.doesNotMatch(overlayCss, /#dsh-sub-overlay\s+\.dsh-item\.active[^}]*animation:/s);
});
