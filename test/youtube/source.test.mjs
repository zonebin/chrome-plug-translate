import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SUBTITLE_SOURCE_PROTOCOL_VERSION,
  createDeferred,
  createFakeSubtitleSource,
  createSubtitleBatchGate,
  parseJson3Captions
} from '../../src/youtube/source/index.mjs';
import { cue, createLimits } from './helpers.mjs';

test('JSON3 parsing bounds raw bytes before parsing and rejects hostile shapes', () => {
  const limits = {
    maxItems: 4,
    maxBytes: 1024,
    maxTextChars: 50
  };
  const oversized = parseJson3Captions('{"events":[]}', { ...limits, maxBytes: 4 });
  assert.equal(oversized.ok, false);
  assert.equal(oversized.error.code, 'payload-too-large');

  assert.equal(parseJson3Captions('{not-json', limits).error.code, 'invalid-json');
  assert.equal(parseJson3Captions({ events: 'nope' }, limits).error.code, 'invalid-shape');
  assert.equal(
    parseJson3Captions({ events: [{ tStartMs: -1, segs: [] }] }, limits).error.code,
    'invalid-time'
  );
  assert.equal(
    parseJson3Captions({
      events: [{ tStartMs: 0, dDurationMs: 1000, segs: [{ utf8: { bad: true } }] }]
    }, limits).error.code,
    'invalid-text'
  );
});

test('JSON3 parsing keeps markup as literal text, removes duplicates, and normalizes words', () => {
  const limits = { maxItems: 8, maxBytes: 4096, maxTextChars: 200 };
  const payload = {
    events: [
      {
        tStartMs: 1000,
        dDurationMs: 2000,
        segs: [
          { utf8: '  <script>alert(1)</script>  ', tOffsetMs: 0 },
          { utf8: '<script>alert(1)</script>', tOffsetMs: 0 },
          { utf8: 'world', tOffsetMs: 500, dDurationMs: 9000 }
        ]
      },
      {
        tStartMs: 2000,
        dDurationMs: 1000,
        segs: [{ utf8: '   ' }]
      }
    ]
  };

  const result = parseJson3Captions(payload, limits);
  assert.equal(result.ok, true);
  assert.equal(result.cues.length, 1);
  assert.equal(result.cues[0].text, '<script>alert(1)</script> world');
  assert.deepEqual(result.cues[0].words, [
    { text: '<script>alert(1)</script>', start: 1, end: 3 },
    { text: 'world', start: 1.5, end: 3 }
  ]);
  assert.ok(result.bytes <= limits.maxBytes);
});

test('cue normalization rejects invalid timing, words, and per-batch budgets', () => {
  const limits = { maxItems: 2, maxBytes: 512, maxTextChars: 20 };

  const flat = createSubtitleBatchGate({
    requestId: 'request-1',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: createLimits({
      maxBatchItems: 2,
      maxBatchBytes: 512,
      maxBatches: 2,
      maxSessionItems: 2,
      maxSessionBytes: 512
    })
  });
  const badTiming = flat.accept({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-1',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: true,
    items: [cue(5, 4, 'backwards')]
  });
  assert.equal(badTiming.ok, false);
  assert.equal(badTiming.error.code, 'invalid-time');

  const tooMany = createSubtitleBatchGate({
    requestId: 'request-too-many',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: createLimits({
      maxBatchItems: 2,
      maxBatchBytes: 512,
      maxBatches: 2,
      maxSessionItems: 2,
      maxSessionBytes: 512
    })
  }).accept({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-too-many',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: true,
    items: [cue(0, 1, 'a'), cue(1, 2, 'b'), cue(2, 3, 'c')]
  });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.error.code, 'batch-items-exceeded');

  const invalidWords = createSubtitleBatchGate({
    requestId: 'request-2',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: createLimits()
  }).accept({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-2',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: true,
    items: [{
      start: 0,
      end: 1,
      text: 'hello',
      words: [{ text: 'hello', start: 0, end: 0.5 }, { text: 'bad', start: 2, end: 1 }]
    }]
  });
  assert.equal(invalidWords.ok, false);
  assert.equal(invalidWords.error.code, 'invalid-words');

  const rawLimits = { maxItems: 1, maxBytes: 80, maxTextChars: 20 };
  const oversizedGate = createSubtitleBatchGate({
    requestId: 'request-3',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: createLimits({
      maxBatchItems: 2,
      maxBatchBytes: rawLimits.maxBytes,
      maxSessionItems: 2,
      maxSessionBytes: rawLimits.maxBytes
    })
  });
  const tooLarge = oversizedGate.accept({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-3',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: true,
    items: [cue(0, 1, 'x'.repeat(100))]
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, 'payload-too-large');
});

test('batch gate enforces identity, sequence, finality, and cumulative budgets', () => {
  const limits = createLimits({
    maxBatchItems: 2,
    maxBatchBytes: 512,
    maxBatches: 3,
    maxSessionItems: 3,
    maxSessionBytes: 900
  });
  const batch = (overrides = {}) => ({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-1',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: false,
    items: [cue(0, 1, 'one')],
    ...overrides
  });
  const newGate = (overrides = {}) => createSubtitleBatchGate({
    requestId: 'request-1',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: { ...limits, ...overrides }
  });

  assert.equal(
    newGate().accept(batch({ protocolVersion: 99 })).error.code,
    'unsupported-protocol-version'
  );
  assert.equal(newGate().accept(batch({ requestId: 'other' })).error.code, 'request-mismatch');
  assert.equal(newGate().accept(batch({ contentId: 'video-b' })).error.code, 'content-mismatch');
  assert.equal(
    newGate().accept(batch({ contentVersion: 'v2' })).error.code,
    'content-version-mismatch'
  );
  assert.equal(newGate().accept(batch({ sequence: 1 })).error.code, 'out-of-order-batch');

  const live = newGate();
  const first = live.accept(batch());
  assert.equal(first.ok, true);
  assert.equal(first.complete, false);
  assert.equal(
    live.accept(batch({ sequence: 0, final: true })).error.code,
    'duplicate-or-stale-batch'
  );

  const duplicateGate = newGate();
  assert.equal(duplicateGate.accept(batch()).ok, true);
  assert.equal(
    duplicateGate.accept(batch({ sequence: 0 })).error.code,
    'duplicate-or-stale-batch'
  );

  const overItemsGate = newGate();
  assert.equal(
    overItemsGate.accept(batch({ items: [cue(0, 1, 'a'), cue(1, 2, 'b')] })).ok,
    true
  );
  const overItems = overItemsGate.accept(batch({
    sequence: 1,
    final: true,
    items: [cue(2, 3, 'c'), cue(3, 4, 'd')]
  }));
  assert.equal(overItems.error.code, 'session-items-exceeded');

  const completeGate = newGate();
  assert.equal(
    completeGate.accept(batch({ items: [cue(0, 1, 'a'), cue(1, 2, 'b')] })).ok,
    true
  );
  const complete = completeGate.accept(batch({
    sequence: 1,
    final: true,
    items: []
  }));
  assert.equal(complete.ok, true);
  assert.equal(complete.complete, true);
  assert.equal(
    completeGate.accept(batch({ sequence: 2, final: true })).error.code,
    'batch-after-complete'
  );

  const tooManyBatches = newGate({ maxBatches: 1 });
  assert.equal(tooManyBatches.accept(batch()).ok, true);
  assert.equal(
    tooManyBatches.accept(batch({ sequence: 1, final: true })).error.code,
    'too-many-batches'
  );

  const sessionBytesGate = newGate({
    maxBatchItems: 2,
    maxBatchBytes: 256,
    maxSessionItems: 4,
    maxSessionBytes: 100
  });
  assert.equal(
    sessionBytesGate.accept(batch({ items: [cue(0, 1, 'a'.repeat(40))] })).ok,
    true
  );
  const overBytes = sessionBytesGate.accept(batch({
    sequence: 1,
    final: true,
    items: [cue(1, 2, 'b'.repeat(20))]
  }));
  assert.equal(overBytes.ok, false);
  assert.equal(overBytes.error.code, 'session-bytes-exceeded');
});

test('fake source yields bounded batches with request identity and honors cancellation', async () => {
  const limits = createLimits({ maxBatchItems: 2 });
  const source = createFakeSubtitleSource({
    scripts: [{
      contentId: 'video-a',
      contentVersion: 'v1',
      items: [cue(0, 1, 'a'), cue(1, 2, 'b'), cue(2, 3, 'c')],
      chunkSize: 2
    }]
  });
  const request = {
    requestId: 'load-1',
    contentId: 'video-a',
    contentVersion: 'v1'
  };
  const received = [];
  for await (const batch of source.load(request, {})) received.push(batch);
  assert.equal(received.length, 2);
  assert.deepEqual(received.map((batch) => batch.sequence), [0, 1]);
  assert.equal(received[0].final, false);
  assert.equal(received[1].final, true);
  assert.ok(received.every((batch) => batch.requestId === 'load-1'));
  assert.equal(source.getStats().completed, 1);
  assert.equal(source.getCalls()[0].request.contentId, 'video-a');

  const gate = createDeferred();
  const blockedSource = createFakeSubtitleSource({
    scripts: [{
      contentId: 'video-b',
      contentVersion: 'v1',
      items: [cue(0, 1, 'later')],
      gate: gate.promise
    }]
  });
  const controller = new AbortController();
  const consumer = (async () => {
    for await (const batch of blockedSource.load({
      requestId: 'load-2',
      contentId: 'video-b',
      contentVersion: 'v1'
    }, { signal: controller.signal })) {
      assert.fail(`unexpected batch ${batch.sequence}`);
    }
  })();
  controller.abort();
  gate.resolve();
  await assert.rejects(consumer, (error) => error.name === 'AbortError');
  assert.equal(blockedSource.getStats().aborted, 1);
  assert.ok(limits.maxBatchItems >= received[0].items.length);
});

test('cue normalization rejects non-monotonic word start and end ordering', () => {
  const gate = () => createSubtitleBatchGate({
    requestId: 'request-mono',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: createLimits()
  });
  const wrap = (items) => ({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-mono',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: true,
    items
  });

  const outOfOrder = gate().accept(wrap([{
    start: 0,
    end: 3,
    text: 'first second',
    words: [
      { text: 'first', start: 2, end: 3 },
      { text: 'second', start: 0, end: 1 }
    ]
  }]));
  assert.equal(outOfOrder.ok, false);
  assert.equal(outOfOrder.error.code, 'invalid-words');

  const decreasingEnd = gate().accept(wrap([{
    start: 0,
    end: 3,
    text: 'first second',
    words: [
      { text: 'first', start: 0, end: 3 },
      { text: 'second', start: 1, end: 2 }
    ]
  }]));
  assert.equal(decreasingEnd.ok, false);
  assert.equal(decreasingEnd.error.code, 'invalid-words');
});

test('batch gate enforces total bytes including envelope overhead across empty, boundary, and multi-batch inputs', () => {
  const batch = (overrides = {}) => ({
    protocolVersion: SUBTITLE_SOURCE_PROTOCOL_VERSION,
    requestId: 'request-bytes',
    contentId: 'video-a',
    contentVersion: 'v1',
    sequence: 0,
    final: true,
    items: [],
    ...overrides
  });
  const newGate = (maxSessionBytes, maxBatchBytes = 256) => createSubtitleBatchGate({
    requestId: 'request-bytes',
    contentId: 'video-a',
    contentVersion: 'v1',
    limits: createLimits({
      maxBatchItems: 2,
      maxBatchBytes,
      maxBatches: 4,
      maxSessionItems: 4,
      maxSessionBytes
    })
  });

  const emptyUnderLimit = newGate(16);
  const emptyRejected = emptyUnderLimit.accept(batch());
  assert.equal(emptyRejected.ok, false);
  assert.equal(emptyRejected.error.code, 'session-bytes-exceeded');
  assert.equal(emptyUnderLimit.getStats().bytes, 32);

  const emptyExactMinusOne = newGate(31).accept(batch());
  assert.equal(emptyExactMinusOne.ok, false);
  assert.equal(emptyExactMinusOne.error.code, 'session-bytes-exceeded');

  const emptyExact = newGate(32);
  const emptyAccepted = emptyExact.accept(batch());
  assert.equal(emptyAccepted.ok, true);
  assert.equal(emptyAccepted.complete, true);
  assert.equal(emptyAccepted.bytes, 32);
  assert.equal(emptyExact.getStats().bytes, 32);

  const singleExact = newGate(96);
  const singleAccepted = singleExact.accept(batch({ items: [cue(0, 1, 'a'.repeat(40))] }));
  assert.equal(singleAccepted.ok, true);
  assert.equal(singleAccepted.bytes, 96);
  assert.equal(singleExact.getStats().bytes, 96);

  const singleOverByOne = newGate(95).accept(batch({ items: [cue(0, 1, 'a'.repeat(40))] }));
  assert.equal(singleOverByOne.ok, false);
  assert.equal(singleOverByOne.error.code, 'session-bytes-exceeded');

  // 32 envelope + (24 + 40) + (24 + 20) = 140 bytes total.
  const multiExact = newGate(140);
  const exactFirst = multiExact.accept(batch({
    sequence: 0,
    final: false,
    items: [cue(0, 1, 'a'.repeat(40))]
  }));
  assert.equal(exactFirst.ok, true);
  assert.equal(exactFirst.bytes, 96);
  const exactSecond = multiExact.accept(batch({
    sequence: 1,
    final: true,
    items: [cue(1, 2, 'b'.repeat(20))]
  }));
  assert.equal(exactSecond.ok, true);
  assert.equal(exactSecond.complete, true);
  assert.equal(exactSecond.bytes, 140);
  assert.equal(multiExact.getStats().bytes, 140);

  const multiOverByOne = newGate(139);
  assert.equal(multiOverByOne.accept(batch({
    sequence: 0,
    final: false,
    items: [cue(0, 1, 'a'.repeat(40))]
  })).ok, true);
  const boundaryRejected = multiOverByOne.accept(batch({
    sequence: 1,
    final: true,
    items: [cue(1, 2, 'b'.repeat(20))]
  }));
  assert.equal(boundaryRejected.ok, false);
  assert.equal(boundaryRejected.error.code, 'session-bytes-exceeded');
  assert.equal(multiOverByOne.getStats().bytes, 96);

  const multiOverLimit = newGate(130);
  assert.equal(multiOverLimit.accept(batch({
    sequence: 0,
    final: false,
    items: [cue(0, 1, 'a'.repeat(40))]
  })).ok, true);
  const multiRejected = multiOverLimit.accept(batch({
    sequence: 1,
    final: true,
    items: [cue(1, 2, 'b'.repeat(20))]
  }));
  assert.equal(multiRejected.ok, false);
  assert.equal(multiRejected.error.code, 'session-bytes-exceeded');
  assert.equal(multiOverLimit.getStats().bytes, 96);
});
