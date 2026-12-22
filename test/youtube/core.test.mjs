import test from 'node:test';
import assert from 'node:assert/strict';

import { createFakeSubtitleSource } from '../../src/youtube/source/index.mjs';
import { cue, createHarness, createTestPolicy, flushTasks } from './helpers.mjs';

function sourceFor(contentId, contentVersion, items, extra = {}) {
  return createFakeSubtitleSource({
    scripts: [{ contentId, contentVersion, items, ...extra }]
  });
}

function acceptCommand(core, command, text) {
  return core.acceptTranslation({
    requestId: command.payload.requestId,
    token: command.payload.token,
    text
  });
}

test('load reports a small ready state, and paused documents schedule no translation work', async () => {
  const harness = createHarness();
  const source = sourceFor('video-a', 'content-1', [
    cue(0, 3, 'Hello world'),
    cue(4, 7, 'Second line')
  ], { chunkSize: 1 });

  const loaded = await harness.core.loadFromSource(source);
  assert.equal(loaded.ok, true);
  assert.equal(loaded.status, 'ready');
  const readyState = harness.core.getState();
  assert.equal(readyState.status, 'ready');
  assert.equal(readyState.sentenceCount, 2);
  assert.equal(readyState.activeIndex, 0);
  assert.equal(readyState.translation.status, 'missing');
  assert.equal(readyState.suppressNativeCaptions, true);
  assert.equal(Object.hasOwn(readyState, 'sentences'), false);
  assert.equal(harness.commands('translation-request').length, 0);
  assert.equal(harness.core.getSentence(0).text, 'Hello world');
  assert.equal(Object.isFrozen(harness.core.getDocument()), true);
  assert.equal(Object.isFrozen(harness.core.getSentence(0).words[0]), true);
  harness.drainEvents();

  const initialRevision = harness.core.getState().revision;
  harness.clock.advance(60_000);
  await flushTasks();
  assert.equal(harness.core.getState().revision, initialRevision);
  assert.equal(harness.events.length, 0);
});

test('progress updates emit only on sentence or learning-word boundaries, never as a frame loop', async () => {
  const harness = createHarness({ mode: 'learning' });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [{
    start: 0,
    end: 3,
    text: 'one two three',
    words: [
      { text: 'one', start: 0, end: 1 },
      { text: 'two', start: 1, end: 2 },
      { text: 'three', start: 2, end: 3 }
    ]
  }]));
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 0.1, paused: false });
  const startEvents = harness.drainEvents();
  assert.equal(harness.states(startEvents).at(-1).activeWordIndex, 0);
  assert.equal(harness.commands('translation-request', startEvents).length, 1);

  const revision = harness.core.getState().revision;
  for (let index = 1; index <= 100; index += 1) {
    harness.clock.advance(10);
    harness.core.reportPlayback({ currentTime: 0.1 + index * 0.008, paused: false });
  }
  assert.equal(harness.events.length, 0);
  assert.equal(harness.core.getState().revision, revision);

  harness.core.reportPlayback({ currentTime: 1.1, paused: false });
  const wordEvents = harness.drainEvents();
  assert.equal(harness.states(wordEvents).at(-1).activeWordIndex, 1);

  harness.clock.advance(10_000);
  harness.core.reportPlayback({ currentTime: 1.2, paused: false });
  assert.equal(harness.events.length, 0);
});

test('legacy mode never exposes word highlighting while learning mode does', async () => {
  const harness = createHarness({ mode: 'legacy' });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [{
    start: 0,
    end: 2,
    text: 'hello world',
    words: [
      { text: 'hello', start: 0, end: 1 },
      { text: 'world', start: 1, end: 2 }
    ]
  }]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 1.1, paused: false });
  assert.equal(harness.core.getState().activeWordIndex, null);

  harness.drainEvents();
  harness.core.setMode('learning');
  assert.equal(harness.core.getState().activeWordIndex, 1);
  assert.equal(harness.core.getState().mode, 'learning');
});

test('hiding aborts an in-flight load, cancels work, stays silent while hidden, and requires an explicit reload', async () => {
  const harness = createHarness();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const source = sourceFor('video-a', 'content-1', [cue(0, 2, 'late')], { gate });

  const loading = harness.core.loadFromSource(source);
  await flushTasks();
  harness.drainEvents();

  harness.core.setVisibility(false);
  const hideEvents = harness.drainEvents();
  assert.equal(harness.states(hideEvents).at(-1).status, 'hidden');
  assert.equal(harness.core.getState().suppressNativeCaptions, false);
  assert.equal(harness.core.getState().activeIndex, -1);

  release();
  const result = await loading;
  assert.equal(result.reason, 'canceled');
  assert.equal(harness.core.getDocument(), null);
  assert.equal(harness.core.getState().sentenceCount, 0);

  for (let index = 0; index < 12; index += 1) {
    harness.clock.advance(10_000);
    harness.core.reportPlayback({ currentTime: index * 10, paused: false });
  }
  assert.equal(harness.events.length, 0);

  harness.core.setVisibility(true);
  const showEvents = harness.drainEvents();
  assert.equal(harness.states(showEvents).at(-1).status, 'idle');
  assert.equal(harness.commands('load-required', showEvents).length, 1);
  assert.equal(harness.commands('translation-request', showEvents).length, 0);
});

test('hidden tabs cancel pending translations and resume only from a later playback event', async () => {
  const harness = createHarness();
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 3, 'First'),
    cue(4, 7, 'Second')
  ]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const requested = harness.drainEvents();
  const pendingIds = harness.commands('translation-request', requested)
    .map((command) => command.payload.requestId);
  assert.equal(pendingIds.length, 2);

  harness.core.setVisibility(false);
  const hiddenEvents = harness.drainEvents();
  const cancel = harness.commands('translation-cancel', hiddenEvents)[0];
  assert.deepEqual(cancel.payload.requestIds, pendingIds);
  assert.equal(cancel.payload.reason, 'hidden');
  assert.equal(harness.core.getState().pendingTranslationCount, 0);

  harness.clock.advance(5_000);
  harness.core.setVisibility(true);
  const visibleEvents = harness.drainEvents();
  assert.equal(harness.commands('load-required', visibleEvents).length, 0);
  assert.equal(harness.commands('translation-request', visibleEvents).length, 0);

  harness.core.reportPlayback({ currentTime: 0.5, paused: false });
  assert.equal(harness.commands('translation-request').length, 2);
});

test('pause stops new translation requests, and resume triggers them without a timer', async () => {
  const harness = createHarness({
    policy: createTestPolicy({ scheduling: { lookaheadSentences: 1 } })
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 1, 'First'),
    cue(2, 3, 'Second')
  ]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  assert.equal(harness.commands('translation-request').length, 1);
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 2.1, paused: true });
  const pausedEvents = harness.drainEvents();
  assert.equal(harness.core.getState().paused, true);
  assert.equal(harness.core.getState().activeIndex, 1);
  assert.equal(harness.commands('translation-request', pausedEvents).length, 0);

  for (let index = 0; index < 8; index += 1) {
    harness.clock.advance(3_000);
    harness.core.reportPlayback({ currentTime: 2.2, paused: true });
  }
  assert.equal(harness.events.length, 0);
  assert.equal(harness.core.getState().pendingTranslationCount, 1);
  const pendingBeforeResume = harness.core.getState().pendingTranslationCount;

  harness.core.reportPlayback({ currentTime: 2.2, paused: false });
  const resumedEvents = harness.drainEvents();
  assert.equal(harness.commands('translation-request', resumedEvents).length, 1);
  assert.equal(harness.core.getState().pendingTranslationCount, pendingBeforeResume + 1);
});

test('content switches invalidate old source and translation tokens and clear all old data', async () => {
  const harness = createHarness();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const lateSource = {
    async *load(request) {
      await gate;
      yield {
        protocolVersion: 1,
        requestId: request.requestId,
        contentId: request.contentId,
        contentVersion: request.contentVersion,
        sequence: 0,
        final: true,
        items: [cue(0, 2, 'belongs to old content')]
      };
    }
  };

  const oldLoad = harness.core.loadFromSource(lateSource);
  await flushTasks();
  harness.drainEvents();

  harness.core.switchContent({ contentId: 'video-b', contentVersion: 'content-2' });
  const switchEvents = harness.drainEvents();
  assert.equal(harness.states(switchEvents).at(-1).contentId, 'video-b');
  assert.equal(harness.commands('load-required', switchEvents).length, 1);

  release();
  const lateResult = await oldLoad;
  assert.equal(lateResult.reason, 'canceled');
  assert.equal(harness.core.getState().contentId, 'video-b');
  assert.equal(harness.core.getState().sentenceCount, 0);
  assert.equal(harness.core.getDocument(), null);

  await harness.core.loadFromSource(sourceFor('video-b', 'content-2', [cue(0, 2, 'New')]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const request = harness.commands('translation-request')[0];
  harness.drainEvents();

  harness.core.switchContent({ contentId: 'video-c', contentVersion: 'content-3' });
  const lateTranslation = await harness.core.acceptTranslation({
    requestId: request.payload.requestId,
    token: request.payload.token,
    text: 'old translation'
  });
  assert.equal(lateTranslation.ok, false);
  assert.equal(harness.core.getState().translation, null);
  assert.equal(harness.core.getState().status, 'idle');
});

test('settings changes cancel old requests, reject late results, and retarget new work', async () => {
  const harness = createHarness({
    policy: createTestPolicy({ scheduling: { lookaheadSentences: 1 } })
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 3, 'Hello')]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const oldRequest = harness.commands('translation-request')[0];
  harness.drainEvents();

  harness.core.setSettingsSnapshot({
    settingsVersion: 2,
    translationVersion: 2,
    mode: 'legacy',
    enabled: true
  });
  const settingsEvents = harness.drainEvents();
  const cancel = harness.commands('translation-cancel', settingsEvents)[0];
  assert.equal(cancel.payload.reason, 'translation-settings-changed');
  const newRequests = harness.commands('translation-request', settingsEvents);
  assert.equal(newRequests.length, 1);
  assert.equal(newRequests[0].payload.token.settingsVersion, 2);
  assert.equal(newRequests[0].payload.token.translationVersion, 2);

  const late = await acceptCommand(harness.core, oldRequest, 'late');
  assert.equal(late.ok, false);
  assert.equal(harness.core.getState().pendingTranslationCount, 1);
  assert.equal(harness.core.getState().translation.status, 'pending');

  const accepted = await acceptCommand(harness.core, newRequests[0], 'current');
  assert.equal(accepted.ok, true);
  assert.equal(harness.core.getState().translation.status, 'ready');
  assert.equal(harness.core.getState().translation.text, 'current');

  const duplicate = await acceptCommand(harness.core, newRequests[0], 'overwrite');
  assert.equal(duplicate.ok, false);
  assert.equal(duplicate.reason, 'unknown-or-stale-request');
  assert.equal(harness.core.getState().translation.text, 'current');
});

test('forged token fields cannot settle a pending request, and protocol data never contains unrelated secrets', async () => {
  const harness = createHarness({
    provider: 'openai',
    apiKey: 'SENTINEL-SECRET-MUST-NOT-LEAK'
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 3, 'Hello')]));
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const request = harness.commands('translation-request')[0];
  assert.ok(request);
  assert.equal(
    JSON.stringify(harness.events).includes('SENTINEL-SECRET-MUST-NOT-LEAK'),
    false
  );
  assert.equal(
    JSON.stringify(harness.core.getState()).includes('SENTINEL-SECRET-MUST-NOT-LEAK'),
    false
  );
  assert.equal(
    JSON.stringify(request.payload).includes('SENTINEL-SECRET-MUST-NOT-LEAK'),
    false
  );

  const forged = await harness.core.acceptTranslation({
    requestId: request.payload.requestId,
    token: { ...request.payload.token, contentVersion: 'other-content' },
    text: 'forged'
  });
  assert.equal(forged.ok, false);
  assert.equal(forged.reason, 'unknown-or-stale-request');
  assert.equal(harness.core.getState().pendingTranslationCount, 1);
  assert.equal(harness.core.getState().translation.status, 'pending');

  const accepted = await acceptCommand(harness.core, request, 'real');
  assert.equal(accepted.ok, true);
  assert.equal(harness.core.getState().translation.text, 'real');
});

test('failures are persistent, manually retryable, and never auto-loop on progress', async () => {
  const harness = createHarness({
    policy: createTestPolicy({ scheduling: { lookaheadSentences: 1 } })
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 3, 'Hello')]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const failedRequest = harness.commands('translation-request')[0];
  harness.drainEvents();

  const failed = harness.core.failTranslation({
    requestId: failedRequest.payload.requestId,
    token: failedRequest.payload.token,
    errorCode: 'rate-limited',
    retryable: true
  });
  assert.equal(failed.ok, true);
  assert.equal(harness.core.getState().translation.status, 'failed');
  assert.equal(harness.core.getState().translation.errorCode, 'rate-limited');
  harness.drainEvents();

  for (let index = 0; index < 8; index += 1) {
    harness.clock.advance(200);
    harness.core.reportPlayback({ currentTime: 0.2 + index * 0.1, paused: false });
  }
  assert.equal(harness.events.length, 0);
  assert.equal(harness.commands('translation-request').length, 0);

  const key = harness.core.getState().activeKey;
  const retried = harness.core.retryTranslation(key);
  assert.equal(retried.ok, true);
  const retryEvents = harness.drainEvents();
  const retryRequest = harness.commands('translation-request', retryEvents)[0];
  assert.ok(retryRequest);
  assert.equal(harness.core.getState().failedTranslationCount, 0);
  assert.equal(harness.core.getState().translation.status, 'pending');
  assert.equal((await acceptCommand(harness.core, retryRequest, 'Recovered')).ok, true);
  assert.equal(harness.core.getState().translation.text, 'Recovered');
});

test('settings versions clear failure markers while preserving ready text when translation policy is unchanged', async () => {
  const harness = createHarness({
    policy: createTestPolicy({ scheduling: { lookaheadSentences: 1 } })
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First'),
    cue(3, 5, 'Second')
  ]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const first = harness.commands('translation-request')[0];
  assert.equal((await acceptCommand(harness.core, first, 'Ready text')).ok, true);
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 3, paused: false });
  const second = harness.commands('translation-request')[0];
  assert.ok(second);
  harness.core.failTranslation({
    requestId: second.payload.requestId,
    token: second.payload.token,
    errorCode: 'server-error',
    retryable: true
  });
  assert.equal(harness.core.getState().translation.status, 'failed');
  harness.drainEvents();

  harness.core.setSettingsSnapshot({
    settingsVersion: 2,
    translationVersion: 1,
    mode: 'legacy',
    enabled: true
  });
  const events = harness.drainEvents();
  assert.equal(harness.commands('translation-request', events).length, 1);
  assert.equal(harness.core.getState().failedTranslationCount, 0);
  assert.equal(harness.core.getState().translation.status, 'pending');
  assert.equal(harness.core.getTranslation(first.payload.key).status, 'ready');
});

test('disable, host failure, and destroy release documents, listeners, pending work, and native suppression', async () => {
  const harness = createHarness();
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First'),
    cue(3, 5, 'Second')
  ]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  assert.equal(harness.commands('translation-request').length, 2);
  harness.drainEvents();

  harness.core.setEnabled(false);
  const disabledEvents = harness.drainEvents();
  assert.equal(harness.commands('translation-cancel', disabledEvents).length, 1);
  const disabledState = harness.core.getState();
  assert.equal(disabledState.status, 'disabled');
  assert.equal(disabledState.sentenceCount, 0);
  assert.equal(disabledState.pendingTranslationCount, 0);
  assert.equal(disabledState.suppressNativeCaptions, false);
  assert.equal(harness.core.getDocument(), null);
  assert.equal(harness.core.getSentence(0), null);
  assert.equal(harness.core.getTranslation('any').status, 'missing');

  harness.core.setEnabled(true);
  assert.equal(harness.core.getState().status, 'idle');
  assert.equal(harness.commands('load-required').length, 1);
  harness.drainEvents();

  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 2, 'Recovered')]));
  const recoveredLoadEvents = harness.drainEvents();
  assert.equal(harness.commands('translation-request', recoveredLoadEvents).length, 1);
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  assert.equal(harness.commands('translation-request').length, 0);
  harness.drainEvents();

  harness.core.markUnavailable('caption-dom-missing');
  const unavailableEvents = harness.drainEvents();
  assert.equal(harness.commands('translation-cancel', unavailableEvents).length, 1);
  const unavailableState = harness.core.getState();
  assert.equal(unavailableState.status, 'failed');
  assert.equal(unavailableState.statusDetail, 'caption-dom-missing');
  assert.equal(unavailableState.suppressNativeCaptions, false);
  assert.equal(harness.core.getDocument(), null);

  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 2, 'Again')]));
  assert.equal(harness.core.getState().status, 'ready');
  const healedLoadEvents = harness.drainEvents();
  const pending = harness.commands('translation-request', healedLoadEvents)[0];
  assert.ok(pending);
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  harness.drainEvents();

  harness.core.destroy();
  const destroyEvents = harness.drainEvents();
  assert.equal(harness.core.getState().status, 'destroyed');
  assert.equal(harness.commands('translation-cancel', destroyEvents).length, 1);
  assert.equal(harness.states(destroyEvents).at(-1).status, 'destroyed');
  assert.equal((await harness.core.acceptTranslation({
    requestId: pending.payload.requestId,
    token: pending.payload.token,
    text: 'too late'
  })).ok, false);
  harness.clock.advance(30_000);
  harness.core.reportPlayback({ currentTime: 1, paused: false });
  assert.equal(harness.events.length, 0);
});

test('switching mode off releases state and returning to a subtitle mode requires an explicit load', async () => {
  const harness = createHarness();
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 2, 'Hello')]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  assert.equal(harness.commands('translation-request').length, 1);
  harness.drainEvents();

  harness.core.setMode('off');
  const offEvents = harness.drainEvents();
  assert.equal(harness.commands('translation-cancel', offEvents).length, 1);
  assert.equal(harness.core.getState().status, 'disabled');
  assert.equal(harness.core.getState().sentenceCount, 0);
  assert.equal(harness.core.getState().suppressNativeCaptions, false);
  assert.equal(harness.core.getDocument(), null);

  harness.core.setMode('legacy');
  const restartEvents = harness.drainEvents();
  assert.equal(harness.core.getState().status, 'idle');
  assert.equal(harness.commands('load-required', restartEvents).length, 1);
  assert.equal(harness.commands('translation-request', restartEvents).length, 0);
});

test('session translation storage is byte-bounded and evicts older ready entries deterministically', async () => {
  const harness = createHarness({
    policy: createTestPolicy({
      limits: { maxSessionTranslationBytes: 150 },
      scheduling: { lookaheadSentences: 3 }
    })
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 1, 'one'),
    cue(2, 3, 'two'),
    cue(4, 5, 'three')
  ]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const requests = harness.commands('translation-request');
  assert.equal(requests.length, 3);
  harness.drainEvents();

  for (const request of requests) {
    assert.equal(
      (await acceptCommand(harness.core, request, 'x'.repeat(60))).ok,
      true
    );
  }
  const keys = requests.map((request) => request.payload.key);
  assert.equal(harness.core.getTranslation(keys[0]).status, 'missing');
  assert.equal(harness.core.getTranslation(keys[1]).status, 'missing');
  assert.equal(harness.core.getTranslation(keys[2]).status, 'ready');
});

test('touching an older ready translation protects it from the next LRU eviction', async () => {
  const harness = createHarness({
    policy: createTestPolicy({
      limits: { maxSessionTranslationBytes: 230 },
      scheduling: { lookaheadSentences: 3 }
    })
  });
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 1, 'one'),
    cue(2, 3, 'two'),
    cue(4, 5, 'three')
  ]));
  harness.drainEvents();
  harness.core.reportPlayback({ currentTime: 0, paused: false });
  const requests = harness.commands('translation-request');
  harness.drainEvents();

  for (const request of requests.slice(0, 2)) {
    assert.equal(
      (await acceptCommand(harness.core, request, 'x'.repeat(60))).ok,
      true
    );
  }
  const firstKey = requests[0].payload.key;
  assert.equal(harness.core.getTranslation(firstKey).status, 'ready');
  assert.equal(
    (await acceptCommand(harness.core, requests[2], 'x'.repeat(60))).ok,
    true
  );

  assert.equal(harness.core.getTranslation(firstKey).status, 'ready');
  assert.equal(harness.core.getTranslation(requests[1].payload.key).status, 'missing');
  assert.equal(harness.core.getTranslation(requests[2].payload.key).status, 'ready');
});

test('unsubscribe stops further state and command delivery without affecting other subscribers', async () => {
  const harness = createHarness();
  const observerEvents = [];
  const unsubscribe = harness.core.subscribe((event) => observerEvents.push(event));
  unsubscribe();

  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 1, 'Hello')]));
  assert.equal(observerEvents.length, 0);
  assert.ok(harness.events.length > 0);
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 0, paused: false });
  assert.equal(observerEvents.length, 0);
  assert.equal(harness.commands('translation-request').length, 1);
});

test('concurrent reloads cancel the older source and only the newest request can commit', async () => {
  const harness = createHarness();
  let releaseFirst;
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  const firstSource = {
    async *load() {
      await gate;
      yield {
        protocolVersion: 1,
        requestId: 'late-first-request',
        contentId: 'video-a',
        contentVersion: 'content-1',
        sequence: 0,
        final: true,
        items: [cue(0, 1, 'stale content')]
      };
    }
  };
  const secondSource = {
    async *load(request) {
      yield {
        protocolVersion: 1,
        requestId: request.requestId,
        contentId: request.contentId,
        contentVersion: request.contentVersion,
        sequence: 0,
        final: true,
        items: [cue(0, 1, 'fresh content')]
      };
    }
  };

  const firstLoad = harness.core.loadFromSource(firstSource);
  await flushTasks();
  const secondLoad = harness.core.loadFromSource(secondSource);
  const secondResult = await secondLoad;
  releaseFirst();
  const firstResult = await firstLoad;

  assert.equal(firstResult.reason, 'canceled');
  assert.equal(secondResult.ok, true);
  assert.equal(harness.core.getSentence(0).text, 'fresh content');
  assert.equal(harness.core.getState().status, 'ready');
});

test('a source stream that ends without a final batch fails closed and restores native captions', async () => {
  const harness = createHarness();
  const truncated = {
    async *load(request) {
      yield {
        protocolVersion: 1,
        requestId: request.requestId,
        contentId: request.contentId,
        contentVersion: request.contentVersion,
        sequence: 0,
        final: false,
        items: [cue(0, 1, 'partial')]
      };
    }
  };
  const result = await harness.core.loadFromSource(truncated);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'incomplete-source');
  const state = harness.core.getState();
  assert.equal(state.status, 'failed');
  assert.equal(state.statusDetail, 'incomplete-source');
  assert.equal(state.sentenceCount, 0);
  assert.equal(state.suppressNativeCaptions, false);
  assert.equal(harness.core.getDocument(), null);
});

test('oversized source sessions and oversized translations fail closed without retaining data', async () => {
  const sourceHarness = createHarness({
    policy: createTestPolicy({
      limits: {
        maxBatchItems: 2,
        maxSessionItems: 2
      }
    })
  });
  const failedLoad = await sourceHarness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 1, 'a'),
    cue(2, 3, 'b'),
    cue(4, 5, 'c')
  ], { chunkSize: 2 }));
  assert.equal(failedLoad.ok, false);
  assert.equal(sourceHarness.core.getState().status, 'failed');
  assert.equal(sourceHarness.core.getState().statusDetail, 'session-items-exceeded');
  assert.equal(sourceHarness.core.getDocument(), null);
  assert.equal(sourceHarness.core.getState().sentenceCount, 0);

  const translationHarness = createHarness({
    policy: createTestPolicy({
      limits: { maxSessionTranslationBytes: 80 },
      scheduling: { lookaheadSentences: 1 }
    })
  });
  await translationHarness.core.loadFromSource(sourceFor('video-a', 'content-1', [cue(0, 2, 'Hello')]));
  translationHarness.drainEvents();
  translationHarness.core.reportPlayback({ currentTime: 0, paused: false });
  const request = translationHarness.commands('translation-request')[0];
  const result = await acceptCommand(translationHarness.core, request, 'x'.repeat(100));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'translation-budget-exceeded');
  assert.equal(translationHarness.core.getState().translation.status, 'failed');
  assert.equal(translationHarness.core.getTranslation(request.payload.key).status, 'failed');
});

test('thousands of cues load in bounded batches and expose constant-size state', async () => {
  const harness = createHarness({
    policy: createTestPolicy({
      limits: {
        maxBatchItems: 1000,
        maxBatchBytes: 2 * 1024 * 1024,
        maxSessionItems: 5000,
        maxSessionBytes: 4 * 1024 * 1024
      }
    })
  });
  const items = Array.from({ length: 5000 }, (_, index) => (
    cue(index * 2, index * 2 + 1, `line ${index}`)
  ));
  const result = await harness.core.loadFromSource(
    sourceFor('video-a', 'content-1', items, { chunkSize: 500 })
  );
  assert.equal(result.ok, true);
  assert.equal(harness.core.getState().sentenceCount, 5000);
  assert.equal(harness.core.getSentence(0).text, 'line 0');
  assert.equal(harness.core.getSentence(4999).text, 'line 4999');
  assert.equal(Object.hasOwn(harness.core.getState(), 'sentences'), false);
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 9998, paused: false });
  assert.equal(harness.core.getState().activeIndex, 4999);
  assert.ok(harness.core.getState().revision > 0);
});

test('auto-pause and repeat emit playback effects only when explicitly enabled', async () => {
  const harness = createHarness();
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.'),
    cue(2, 4, 'Second.')
  ]));
  harness.drainEvents();

  const passive = harness.core.reportPlayback({ currentTime: 1.98, paused: false });
  assert.deepEqual(passive.effects, []);
  harness.drainEvents();

  harness.core.setAutoPause(true);
  assert.equal(harness.core.getState().autoPause, true);
  const paused = harness.core.reportPlayback({ currentTime: 1.98, paused: false });
  assert.deepEqual(paused.effects.map((effect) => effect.name), ['media-pause']);
  assert.equal(harness.commands('media-pause').length, 1);
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 1.0, paused: false });
  assert.deepEqual(harness.core.reportPlayback({ currentTime: 1.98, paused: false }).effects
    .map((effect) => effect.name), ['media-pause']);
  harness.drainEvents();

  harness.core.setRepeat(true, 1);
  const repeatEvents = harness.drainEvents();
  assert.deepEqual(
    harness.commands('media-seek', repeatEvents).map((event) => event.payload.time),
    [2]
  );
  const repeated = harness.core.reportPlayback({ currentTime: 3.97, paused: false });
  assert.deepEqual(repeated.effects.map((effect) => effect.name), ['media-seek']);
  assert.equal(repeated.effects[0].time, 2);
  assert.equal(harness.commands('media-pause').length, 0);
});

test('rapid navigation rejects every stale source callback and leaves only the final session', async () => {
  const harness = createHarness();
  const pending = [];

  for (let index = 0; index < 12; index += 1) {
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const source = {
      async *load(request) {
        await gate;
        yield {
          protocolVersion: 1,
          requestId: request.requestId,
          contentId: request.contentId,
          contentVersion: request.contentVersion,
          sequence: 0,
          final: true,
          items: [cue(0, 2, `stale ${request.contentId}`)]
        };
      }
    };
    const load = harness.core.loadFromSource(source);
    await flushTasks();
    pending.push({ load, release });
    harness.core.switchContent({
      contentId: `video-${index}`,
      contentVersion: `version-${index}`
    });
  }
  harness.drainEvents();

  for (const item of pending.reverse()) item.release();
  const settled = await Promise.all(pending.map((item) => item.load));
  assert.ok(settled.every((result) => result.reason === 'canceled'));
  const finalState = harness.core.getState();
  assert.equal(finalState.contentId, 'video-11');
  assert.equal(finalState.contentVersion, 'version-11');
  assert.equal(finalState.sentenceCount, 0);
  assert.equal(harness.core.getDocument(), null);
  assert.equal(harness.events.length, 0);
  assert.equal(harness.core.getState().translation, null);

  const loaded = await harness.core.loadFromSource(
    sourceFor('video-11', 'version-11', [cue(0, 2, 'final content')])
  );
  assert.equal(loaded.ok, true);
  assert.equal(harness.core.getSentence(0).text, 'final content');
});

test('empty subtitle sources never suppress native captions or expose stale state', async () => {
  const harness = createHarness();
  const result = await harness.core.loadFromSource(
    sourceFor('video-a', 'content-1', [], { chunkSize: 1 })
  );
  assert.equal(result.ok, true);
  assert.equal(result.status, 'empty');
  assert.equal(harness.core.getState().status, 'empty');
  assert.equal(harness.core.getState().sentenceCount, 0);
  assert.equal(harness.core.getState().suppressNativeCaptions, false);
  assert.equal(harness.core.reportPlayback({ currentTime: 3, paused: false }).effects.length, 0);
});

test('core rejects non-monotonic word timings during source load', async () => {
  const harness = createHarness({ mode: 'learning' });
  const result = await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [{
    start: 0,
    end: 3,
    text: 'first second',
    words: [
      { text: 'first', start: 2, end: 3 },
      { text: 'second', start: 0, end: 1 }
    ]
  }]));
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid-words');
  assert.equal(harness.core.getDocument(), null);
  harness.core.reportPlayback({ currentTime: 0.5, paused: false });
  assert.equal(harness.core.getState().activeWordIndex, null);
  harness.core.reportPlayback({ currentTime: 1.5, paused: false });
  assert.equal(harness.core.getState().activeWordIndex, null);
});

test('setAutoPause(true) while paused inside the latch window suppresses immediate pause on resume', async () => {
  const harness = createHarness();
  await harness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.'),
    cue(2, 4, 'Second.')
  ]));
  harness.drainEvents();

  harness.core.reportPlayback({ currentTime: 1.85, paused: true });
  harness.core.setAutoPause(true);
  harness.drainEvents();

  const resumeNearEnd = harness.core.reportPlayback({ currentTime: 1.98, paused: false });
  assert.deepEqual(resumeNearEnd.effects, []);
  const crossIntoSecond = harness.core.reportPlayback({ currentTime: 2.05, paused: false });
  assert.deepEqual(crossIntoSecond.effects, []);
  const secondEnd = harness.core.reportPlayback({ currentTime: 3.98, paused: false });
  assert.deepEqual(secondEnd.effects.map((effect) => effect.name), ['media-pause']);

  // Outside the default 0.2s latch window, resuming still pauses at sentence end.
  const outsideHarness = createHarness();
  await outsideHarness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.')
  ]));
  outsideHarness.core.reportPlayback({ currentTime: 1.7, paused: true });
  outsideHarness.core.setAutoPause(true);
  const pausedAtEnd = outsideHarness.core.reportPlayback({ currentTime: 1.98, paused: false });
  assert.deepEqual(pausedAtEnd.effects.map((effect) => effect.name), ['media-pause']);

  // Custom latch window policy option overrides the default 0.2s window.
  const customHarness = createHarness({
    policy: createTestPolicy({
      playback: { autoPause: { enableLatchOffsetSeconds: 0.5 } }
    })
  });
  await customHarness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.')
  ]));
  customHarness.core.reportPlayback({ currentTime: 1.6, paused: true });
  customHarness.core.setAutoPause(true);
  assert.deepEqual(
    customHarness.core.reportPlayback({ currentTime: 1.98, paused: false }).effects,
    []
  );

  // Synthetic initial paused state before any playback report does not latch a short cue.
  const freshHarness = createHarness();
  await freshHarness.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 0.15, 'Short.')
  ]));
  freshHarness.core.setAutoPause(true);
  assert.deepEqual(
    freshHarness.core.reportPlayback({ currentTime: 0.14, paused: false }).effects
      .map((effect) => effect.name),
    ['media-pause']
  );
});

test('setRepeat(true) preserves pending intent before document load and resolves on load and switch', async () => {
  const beforeLoad = createHarness();
  const enabled = beforeLoad.core.setRepeat(true);
  assert.equal(enabled.ok, true);
  assert.equal(beforeLoad.core.getState().repeatEnabled, true);
  assert.equal(beforeLoad.core.getState().repeatIndex, null);
  beforeLoad.drainEvents();

  await beforeLoad.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.'),
    cue(2, 4, 'Second.')
  ]));
  const loadEvents = beforeLoad.drainEvents();
  assert.equal(beforeLoad.core.getState().repeatEnabled, true);
  assert.equal(beforeLoad.core.getState().repeatIndex, 0);
  assert.equal(beforeLoad.commands('media-play', loadEvents).length, 0);

  const looped = beforeLoad.core.reportPlayback({ currentTime: 1.98, paused: false });
  assert.deepEqual(looped.effects.map((effect) => effect.name), ['media-seek']);
  assert.equal(looped.effects[0].time, 0);
  beforeLoad.drainEvents();

  // Content switch keeps repeat enabled and re-resolves target sentence on the next document.
  beforeLoad.core.switchContent({ contentId: 'video-b', contentVersion: 'content-2' });
  assert.equal(beforeLoad.core.getState().repeatEnabled, true);
  assert.equal(beforeLoad.core.getState().repeatIndex, null);
  await beforeLoad.core.loadFromSource(sourceFor('video-b', 'content-2', [
    cue(5, 7, 'Video B first.')
  ]));
  assert.equal(beforeLoad.core.getState().repeatEnabled, true);
  assert.equal(beforeLoad.core.getState().repeatIndex, 0);
  const switchEvents = beforeLoad.drainEvents();
  assert.deepEqual(
    beforeLoad.commands('media-seek', switchEvents).map((event) => event.payload.time),
    [5]
  );
  assert.equal(beforeLoad.commands('media-play', switchEvents).length, 1);

  // Pending explicit index before load seeks to that sentence once loaded.
  const explicitBeforeLoad = createHarness();
  explicitBeforeLoad.core.setRepeat(true, 1);
  assert.equal(explicitBeforeLoad.core.getState().repeatEnabled, true);
  assert.equal(explicitBeforeLoad.core.getState().repeatIndex, 1);
  explicitBeforeLoad.drainEvents();
  await explicitBeforeLoad.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.'),
    cue(2, 4, 'Second.')
  ]));
  const explicitEvents = explicitBeforeLoad.drainEvents();
  assert.equal(explicitBeforeLoad.core.getState().repeatEnabled, true);
  assert.equal(explicitBeforeLoad.core.getState().repeatIndex, 1);
  assert.deepEqual(
    explicitBeforeLoad.commands('media-seek', explicitEvents).map((event) => event.payload.time),
    [2]
  );
  assert.equal(explicitBeforeLoad.commands('media-play', explicitEvents).length, 1);

  // After load, setRepeat(true) targets active sentence immediately and emits seek/play when paused.
  const afterLoad = createHarness();
  await afterLoad.core.loadFromSource(sourceFor('video-a', 'content-1', [
    cue(0, 2, 'First.'),
    cue(2, 4, 'Second.')
  ]));
  afterLoad.core.reportPlayback({ currentTime: 2.5, paused: true });
  afterLoad.drainEvents();
  afterLoad.core.setRepeat(true);
  const afterEvents = afterLoad.drainEvents();
  assert.equal(afterLoad.core.getState().repeatEnabled, true);
  assert.equal(afterLoad.core.getState().repeatIndex, 1);
  assert.deepEqual(
    afterLoad.commands('media-seek', afterEvents).map((event) => event.payload.time),
    [2]
  );
  assert.equal(afterLoad.commands('media-play', afterEvents).length, 1);

  // Explicit out-of-range index on an already-loaded document still resets repeat.
  afterLoad.core.setRepeat(true, 99);
  assert.equal(afterLoad.core.getState().repeatEnabled, false);
  assert.equal(afterLoad.core.getState().repeatIndex, null);
});
