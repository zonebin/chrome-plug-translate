import test from 'node:test';
import assert from 'node:assert/strict';

import {
  COMPATIBILITY_RULES,
  buildSubtitleDocument,
  createSubtitlePolicy,
  findActiveSentence,
  findWordState,
  makeSentenceKey
} from '../../src/youtube/subtitles/index.mjs';
import { cue, createTestPolicy } from './helpers.mjs';

test('policy validates explicit limits and keeps compatibility rules configurable', () => {
  const policy = createTestPolicy({
    limits: { maxBatchItems: 7, maxBatches: 3 },
    grouping: { maxGapSeconds: 0.2 }
  });
  assert.equal(policy.limits.maxBatchItems, 7);
  assert.equal(policy.limits.maxBatches, 3);
  assert.equal(policy.grouping.maxGapSeconds, 0.2);
  assert.equal(COMPATIBILITY_RULES.grouping.maxGapSeconds, 0.65);
  assert.equal(Object.isFrozen(policy.grouping), true);
  assert.equal(Object.isFrozen(policy), true);

  assert.throws(() => createSubtitlePolicy({
    ...policy,
    limits: { ...policy.limits, maxBatchBytes: 0 }
  }), /positive safe integer/);
  assert.throws(() => createTestPolicy({
    playback: { holdAfterEndSeconds: -1 }
  }), /non-negative finite number/);
});

test('document building sorts, repairs, deduplicates, and expresses grouping through policy', () => {
  const policy = createTestPolicy({
    grouping: {
      maxGapSeconds: 0.5,
      maxSentenceChars: 30,
      sentenceEndChars: '.!?'
    }
  });
  const built = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    policy,
    cues: [
      cue(2, 2, 'continues here'),
      cue(0, 1, 'Hello'),
      cue(0, 1, 'Hello'),
      cue(1.4, 2, 'world'),
      cue(4, 5, 'Done.'),
      cue(5.2, 6, 'Next')
    ]
  });
  assert.equal(built.ok, true);
  const sentences = built.document.sentences;
  assert.deepEqual(sentences.map((sentence) => sentence.text), [
    'Hello world continues here',
    'Done.',
    'Next'
  ]);
  assert.equal(sentences[0].start, 0);
  assert.equal(sentences[0].end, 4);
  assert.equal(sentences[1].start, 4);
  assert.equal(sentences[0].words.length, 4);
  assert.deepEqual(findWordState(sentences[0], 0.5), { index: 0, current: true });
  assert.deepEqual(findWordState(sentences[0], 2.1), { index: 2, current: true });
  assert.deepEqual(findWordState(sentences[0], 4.1), { index: 3, current: false });

  const noMerge = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    policy: createTestPolicy({ grouping: { maxGapSeconds: 0 } }),
    cues: [cue(0, 1, 'Hello'), cue(1.1, 2, 'world')]
  });
  assert.equal(noMerge.document.sentences.length, 2);

  const fallback = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    policy: createTestPolicy({ grouping: { fallbackCueSeconds: 4 } }),
    cues: [cue(10, 10, 'only')]
  });
  assert.equal(fallback.document.sentences[0].end, 14);
  assert.equal(fallback.document.sentences[0].start, 10);

  const empty = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    policy,
    cues: []
  });
  assert.equal(empty.ok, true);
  assert.equal(empty.document.sentences.length, 0);
  assert.equal(empty.document.byteLength > 0, true);
});

test('document rejects invalid identity, oversized text, and out-of-order word data', () => {
  const policy = createTestPolicy({ limits: { maxTextChars: 5, maxIdentityChars: 8 } });
  assert.equal(buildSubtitleDocument({
    contentId: '',
    contentVersion: 'v1',
    cues: [],
    policy
  }).error.code, 'invalid-content-id');
  assert.equal(buildSubtitleDocument({
    contentId: 'too-long-content',
    contentVersion: 'v1',
    cues: [],
    policy
  }).error.code, 'identity-too-long');
  assert.equal(buildSubtitleDocument({
    contentId: 'video',
    contentVersion: 'v1',
    cues: [cue(0, 1, '123456')],
    policy
  }).error.code, 'text-too-long');
  assert.equal(buildSubtitleDocument({
    contentId: 'video',
    contentVersion: 'v1',
    cues: [{
      start: 0,
      end: 1,
      text: 'ok',
      words: [{ text: 'ok', start: 1, end: 0.5 }]
    }],
    policy
  }).error.code, 'invalid-words');
});

test('sentence identity is scoped by content version, text, and index', () => {
  const base = { contentId: 'video-a', contentVersion: 'v1', index: 0, text: 'same' };
  assert.equal(makeSentenceKey(base), makeSentenceKey({ ...base }));
  assert.notEqual(makeSentenceKey(base), makeSentenceKey({ ...base, contentVersion: 'v2' }));
  assert.notEqual(makeSentenceKey(base), makeSentenceKey({ ...base, index: 1 }));
  assert.notEqual(makeSentenceKey(base), makeSentenceKey({ ...base, text: 'changed' }));
  assert.notEqual(makeSentenceKey(base), makeSentenceKey({ ...base, contentId: 'video-b' }));
});

test('document text remains literal data and never gets interpreted', () => {
  const payload = '<img src=x onerror="globalThis.pwned=true"><style>*{display:none}</style>';
  const built = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    cues: [cue(0, 2, payload)],
    policy: createTestPolicy()
  });
  assert.equal(built.ok, true);
  assert.equal(built.document.sentences[0].text, payload);
  assert.equal(Object.hasOwn(globalThis, 'pwned'), false);
});

test('long-video lookup stays bounded and selects the current sentence by binary search', () => {
  const cues = Array.from({ length: 5000 }, (_, index) => (
    cue(index * 2, index * 2 + 1, `line ${index}`)
  ));
  const policy = createTestPolicy({
    limits: {
      maxBatchItems: 1000,
      maxSessionItems: 5000,
      maxSessionBytes: 4 * 1024 * 1024
    }
  });
  const built = buildSubtitleDocument({
    contentId: 'long-video',
    contentVersion: 'v1',
    cues,
    policy
  });
  assert.equal(built.ok, true);
  assert.equal(built.document.sentences.length, 5000);
  assert.equal(findActiveSentence(built.document.sentences, -1), -1);
  assert.equal(findActiveSentence(built.document.sentences, 0), 0);
  assert.equal(findActiveSentence(built.document.sentences, 4998.5), 2499);
  assert.equal(findActiveSentence(built.document.sentences, 9998), 4999);
});

test('document rejects non-monotonic word timings and findWordState handles direct out-of-order input', () => {
  const policy = createTestPolicy();
  const rejected = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    policy,
    cues: [{
      start: 0,
      end: 3,
      text: 'first second',
      words: [
        { text: 'first', start: 2, end: 3 },
        { text: 'second', start: 0, end: 1 }
      ]
    }]
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.error.code, 'invalid-words');

  const decreasingEnd = buildSubtitleDocument({
    contentId: 'video-a',
    contentVersion: 'v1',
    policy,
    cues: [{
      start: 0,
      end: 3,
      text: 'first second',
      words: [
        { text: 'first', start: 0, end: 3 },
        { text: 'second', start: 1, end: 2 }
      ]
    }]
  });
  assert.equal(decreasingEnd.ok, false);
  assert.equal(decreasingEnd.error.code, 'invalid-words');

  const unvalidatedSentence = {
    start: 0,
    end: 3,
    text: 'first second',
    words: [
      { text: 'first', start: 2, end: 3 },
      { text: 'second', start: 0, end: 1 }
    ]
  };
  assert.deepEqual(findWordState(unvalidatedSentence, 0.5), { index: 1, current: true });
  assert.deepEqual(findWordState(unvalidatedSentence, 1.5), { index: 0, current: false });
  assert.deepEqual(findWordState(unvalidatedSentence, 2.5), { index: 0, current: true });
  assert.deepEqual(findWordState(unvalidatedSentence, 3.5), { index: 0, current: false });
});

test('auto-pause enableLatchOffsetSeconds defaults cleanly and validates overrides', () => {
  const base = createTestPolicy();
  assert.equal(COMPATIBILITY_RULES.playback.autoPause.enableLatchOffsetSeconds, 0.2);
  assert.equal(base.playback.autoPause.enableLatchOffsetSeconds, 0.2);

  const omittedAutoPause = { ...base.playback.autoPause };
  delete omittedAutoPause.enableLatchOffsetSeconds;
  const defaulted = createSubtitlePolicy({
    ...base,
    playback: {
      ...base.playback,
      autoPause: omittedAutoPause
    }
  });
  assert.equal(defaulted.playback.autoPause.enableLatchOffsetSeconds, 0.2);

  const overridden = createTestPolicy({
    playback: { autoPause: { enableLatchOffsetSeconds: 0 } }
  });
  assert.equal(overridden.playback.autoPause.enableLatchOffsetSeconds, 0);

  assert.throws(() => createTestPolicy({
    playback: { autoPause: { enableLatchOffsetSeconds: -0.1 } }
  }), /non-negative finite number/);
});
